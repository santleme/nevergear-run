import { describe, expect, it } from 'vitest';
import { WalkDetector } from '../src/detector/walk.ts';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

type Frame = ReturnType<typeof pose>;
/** A run seen only in the knees, with a hop at 5 s; the legs rest from `stopAt` on. */
function kneeRunWithJump(t: number, stopAt = Number.POSITIVE_INFINITY) {
  const jumping = t > 5000 && t < 5500;
  const lift = jumping || t >= stopAt ? 0 : 0.12 * Math.sin((2 * Math.PI * t) / 800);
  const rise = jumping ? 0.12 * Math.sin((Math.PI * (t - 5000)) / 500) : 0;
  const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
  return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
}

function drive(frame: (time: number) => Frame, until: number) {
  const pipeline = new RunPipeline();
  const results = [];
  for (let time = 0; time <= until; time += 33) results.push({ time, ...pipeline.update(frame(time)) });
  return results;
}

describe('brisk walking after a run', () => {
  it('leaves the run state when only walking remains, even above the exit cadence', () => {
    const cycle = 120_000 / 135;
    const results = drive((t) => {
      const sway = 0.1 * 0.14 * Math.sin((2 * Math.PI * t) / cycle);
      const bounce = t < 6000 ? 0.012 * Math.sin((2 * Math.PI * t * 175) / 60_000) : 0;
      return poseWithHipBounce(t, bounce, undefined, sway);
    }, 20_000);
    expect(results.some((r) => r.time < 6000 && r.locomotion.gait === 'run')).toBe(true);
    expect(results.filter((r) => r.time > 14_000).map((r) => r.locomotion.gait)).not.toContain('run');
  });
});

describe('jump in a run seen only in the knees', () => {
  it('keeps running through the jump and the landing', () => {
    const results = drive((t) => kneeRunWithJump(t), 9000);
    expect(results.some((r) => r.events.some((e) => e.type === 'jump'))).toBe(true);
    const after = results.filter((r) => r.time > 4000);
    expect(after.filter((r) => r.locomotion.gait !== 'run').map((r) => r.time)).toEqual([]);
  });

  it('shows a running speed beside the ~150 spm knee cadence', () => {
    // The shoulders stay flat the whole run: without corroborated cadence the HUD read 0.0 m/s
    // next to 150 steps/min.
    const settled = drive((t) => kneeRunWithJump(t), 9000).filter((r) => r.time > 3000 && r.time < 4800);
    expect(settled.every((r) => r.locomotion.cadenceSpm > 100)).toBe(true);
    expect(settled.every((r) => r.continuous.smoothedSpeedMps > 0.5)).toBe(true);
  });

  it('shows running speed when faint shoulder sway repeats once per step pair', () => {
    // A sub-cadence shoulder oscillation too faint to open the displacement gate must not veto
    // the measured knee cadence.
    const settled = drive((t) => {
      const lift = 0.12 * Math.sin((2 * Math.PI * t) / 800);
      const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      const sway = 0.004 * 0.14 * Math.sin((2 * Math.PI * t) / 800);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - sway })) };
    }, 9000).filter((r) => r.time > 3000);
    expect(settled.every((r) => r.locomotion.cadenceSpm > 100)).toBe(true);
    expect(settled.every((r) => r.continuous.smoothedSpeedMps > 0.5)).toBe(true);
  });

  it('keeps running speed during a knee run with mild irregular shoulder wobble, while still vetoing strong jolts', () => {
    const width = 0.14 * (1280 / 720);
    const wobble = drive((t) => {
      const lift = 0.12 * Math.sin((2 * Math.PI * t) / 800);
      const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      const irregular =
        0.012 * width * 0.66 * (Math.sin((2 * Math.PI * t) / 473) + Math.sin((2 * Math.PI * t) / 289));
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - irregular })) };
    }, 4800).filter((r) => r.time > 3000);
    expect(wobble.every((r) => r.locomotion.cadenceSpm > 100)).toBe(true);
    expect(wobble.every((r) => r.continuous.smoothedSpeedMps > 1)).toBe(true);

    let state = 1;
    const jolts = drive((t) => {
      const lift = 0.12 * Math.sin((2 * Math.PI * t) / 800);
      const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      state = (state * 48271) % 2147483647;
      const jolt = 0.25 * width * (state / 2147483647 - 0.5);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - jolt })) };
    }, 4800).filter((r) => r.time > 3000);
    expect(jolts.every((r) => r.continuous.smoothedSpeedMps < 0.2)).toBe(true);
  });

  it('carries the run speed over the landing while the knee window refills', () => {
    // The tracker's bridge publishes an assumed pace after landing: the pre-jump speed must
    // stand until the knee rhythm is measured again — no confidence dip to ~0.4 m/s.
    const results = drive((t) => kneeRunWithJump(t), 9000);
    const landing = results.filter((r) => r.time >= 5500 && r.time <= 7500);
    expect(landing.every((r) => r.continuous.smoothedSpeedMps > 1)).toBe(true);
  });

  it('still brakes when the runner lands and stays at rest', () => {
    const results = drive((t) => kneeRunWithJump(t, 5000), 12_000);
    expect(results.filter((r) => r.time > 9000).every((r) => r.continuous.smoothedSpeedMps < 0.2)).toBe(true);
  });

  it('brakes when the runner takes a couple of steps after landing and then stops', () => {
    const results = drive((t) => kneeRunWithJump(t, 5800), 9000);
    const at7326 = results.find((r) => r.time === 7326)!;
    expect(at7326.continuous.speedMps).toBe(0);
    expect(at7326.continuous.smoothedSpeedMps).toBeLessThan(0.3);
  });

  it('still stops when the legs rest after the landing', () => {
    const results = drive((t) => kneeRunWithJump(t, 5000), 12_000);
    expect(results.filter((r) => r.time > 9000).every((r) => r.controls.sprintSpeed01 === 0)).toBe(true);
  });
});

describe('a run followed by hops', () => {
  it('does not let one carried-over run justify the next hop', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 800;
      const rise = since < 500 ? 0.12 * Math.sin((Math.PI * since) / 500) : 0;
      const base = pose(t);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThan(5);
    expect(results.filter((r) => r.time > 9000 && r.controls.sprintSpeed01 > 0).map((r) => r.time)).toEqual([]);
    // Successive hops without grounded steps collapse the bridge: no cadence, no held speed.
    const secondHopCollapsed = results.find((r) => r.time >= 5800 && r.time <= 6300 && r.locomotion.cadenceSpm === 0);
    expect(secondHopCollapsed).toBeDefined();
    expect(secondHopCollapsed!.continuous.speedMps).toBe(0);
    expect(results.filter((r) => r.time > 9000 && r.continuous.smoothedSpeedMps > 0.2).map((r) => r.time)).toEqual([]);
  });

  it('does not hand the pace from before a jump to a later run', () => {
    const results = drive((t) => {
      // A fast run seen in the knees, a hop, a long rest, then a slow run seen in the shoulders.
      if (t < 5000) {
        const lift = 0.12 * Math.sin((2 * Math.PI * t) / 480);
        const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
        return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 })) };
      }
      if (t < 5500) return poseWithHipBounce(t, 0.1 - 0.12 * Math.sin((Math.PI * (t - 5000)) / 500));
      const bounce = t < 11_000 ? 0 : 0.016 * Math.sin((2 * Math.PI * t * 135) / 60_000);
      return poseWithHipBounce(t, 0.1 + bounce);
    }, 16_000);
    expect(results.some((r) => r.events.some((e) => e.type === 'jump'))).toBe(true);
    expect(Math.max(...results.filter((r) => r.time < 5000).map((r) => r.controls.cadenceSpm))).toBeGreaterThan(220);
    const resumed = results.filter((r) => r.time > 11_000);
    expect(resumed.some((r) => r.controls.sprintSpeed01 > 0)).toBe(true);
    expect(Math.max(...resumed.map((r) => r.controls.cadenceSpm))).toBeLessThan(190);
  });
});

/** Knee run with a hop at each of `jumps`; the legs keep alternating between hops. */
function kneeRunWithHops(t: number, jumps: readonly number[], cycle: number) {
  const start = jumps.find((at) => t > at && t < at + 500);
  const lift = start === undefined ? 0.12 * Math.sin((2 * Math.PI * t) / cycle) : 0;
  const rise = start === undefined ? 0 : 0.12 * Math.sin((Math.PI * (t - start)) / 500);
  const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
  return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
}

describe('jumps in a knee run under imperfect conditions', () => {
  it.each([5247, 5379, 5511, 5676])('survives losing the pose frame at %i ms, in the air', (dropped) => {
    const results = drive((t) => {
      const frame = kneeRunWithJump(t);
      return t === dropped ? { ...frame, landmarks: [], worldLandmarks: [] } : frame;
    }, 9000);
    expect(results.filter((r) => r.time > 4000 && r.controls.sprintSpeed01 === 0).map((r) => r.time)).toEqual([]);
    const landing = results.filter((r) => r.time >= 5500 && r.time <= 7500);
    expect(landing.every((r) => r.continuous.smoothedSpeedMps > 1)).toBe(true);
  });

  it.each([
    [480, 1100],
    [480, 1300],
    [800, 1300],
  ])('keeps running through repeated hops with steps between (cycle %i ms, every %i ms)', (cycle, every) => {
    const jumps = [0, 1, 2, 3].map((n) => 5000 + n * every);
    const results = drive((t) => kneeRunWithHops(t, jumps, cycle), 12_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThanOrEqual(3);
    expect(results.filter((r) => r.time > 4000 && r.controls.sprintSpeed01 === 0).map((r) => r.time)).toEqual([]);
  });
});

describe('hops after landing with one knee held up', () => {
  it('does not count a knee that never alternates as strides', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 1100;
      const rise = since < 500 ? 0.12 * Math.sin((Math.PI * since) / 500) : 0;
      const base = pose(t, { kneeLeft: since < 500 ? 0 : 0.12 });
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0).map((r) => r.time)).toEqual([]);
  });
});

describe('walking with a flickering head', () => {
  it.each([0.7, 0.4, 'flicker'] as const)('registers steady sway with head confidence %s', (head) => {
    let n = 0;
    const results = drive((t) => {
      const base = pose(t, { shiftUserRightSw: 0.1 * Math.sin((2 * Math.PI * t) / 1100) });
      const c = head === 'flicker' ? (n++ % 6 < 3 ? 0.4 : 0.6) : head;
      return { ...base, landmarks: base.landmarks.map((p, i) => (i === 0 ? { ...p, visibility: c, presence: c } : p)) };
    }, 6000);
    expect(results.filter((r) => r.time > 3500).every((r) => r.locomotion.gait === 'walk')).toBe(true);
  });

  it('still rejects a bouncing head', () => {
    const detector = new WalkDetector();
    let out = detector.update(0, 0.5, 0.3, 0.14);
    for (let t = 33; t <= 6000; t += 33)
      out = detector.update(t, 0.5 + 0.018 * Math.sin((2 * Math.PI * t) / 1100), 0.3 + 0.02 * Math.sin(t / 60), 0.14);
    expect(out.walking).toBe(false);
  });

  it('handles head = NaN with default shoulders argument and backward timestamps without NaN', () => {
    const detector = new WalkDetector();
    const cycle = 120_000 / 110;
    let out = detector.update(0, 0.5, Number.NaN, 0.14);
    for (let t = 33; t <= 5000; t += 33) {
      out = detector.update(t, 0.5 + 0.018 * Math.sin((2 * Math.PI * t) / cycle), Number.NaN, 0.14);
    }
    expect(out.walking).toBe(true);
    const reversed = detector.update(1000, 0.6, Number.NaN, 0.14);
    expect(Number.isFinite(reversed.spm)).toBe(true);
  });
});

describe('rapid hops, airborne knee switches, and post-jump sprint pace', () => {
  const WIDTH = 0.14 * (1280 / 720);

  it('stops running when a bounce run turns into rapid 550 ms pogo-hops (< AIRBORNE_MS)', () => {
    const results = drive((t) => {
      if (t < 4000) return poseWithHipBounce(t, 0.15 - 0.09 * Math.sin((2 * Math.PI * 2.8 * t) / 1000) * WIDTH);
      const since = (t - 4000) % 550;
      const rise = since < 400 ? 0.7 * Math.sin((Math.PI * since) / 400) : 0;
      return poseWithHipBounce(t, 0.15 - rise * WIDTH);
    }, 18_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThan(10);
    expect(results.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0)).toEqual([]);
  });

  it('stops running when a knee run turns into rapid 550 ms pogo-hops', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 550;
      const rise = since < 400 ? 0.12 * Math.sin((Math.PI * since) / 400) : 0;
      const base = pose(t);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThan(10);
    const firstJumpAt = results.find((r) => r.events.some((e) => e.type === 'jump'))!.time;
    const secondHopCollapsed = results.find(
      (r) => r.time > firstJumpAt && r.time < firstJumpAt + 700 && r.locomotion.cadenceSpm === 0,
    );
    expect(secondHopCollapsed).toBeDefined();
    expect(secondHopCollapsed!.continuous.speedMps).toBe(0);
    expect(results.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0)).toEqual([]);
  });

  it('does not count airborne knee switches during ascent or late descent as strides', () => {
    const ascent = drive((t) => {
      if (t < 5000) {
        const lift = 0.12 * Math.sin((2 * Math.PI * t) / 800);
        const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
        return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.15 })) };
      }
      const since = (t - 5000) % 1200;
      const rise = since < 800 ? 0.15 * Math.sin((Math.PI * since) / 800) : 0;
      const kneeLeft = since >= 90 && since < 150 ? 0.12 : 0;
      const kneeRight = since >= 150 && since < 210 ? 0.12 : 0;
      const base = pose(t, { kneeLeft, kneeRight });
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.15 - rise })) };
    }, 18_000);
    expect(ascent.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0)).toEqual([]);

    const lateDescent = drive((t) => {
      if (t < 5000) {
        const lift = 0.12 * Math.sin((2 * Math.PI * t) / 800);
        const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
        return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.15 })) };
      }
      const since = (t - 5000) % 1300;
      const rise = since < 950 ? 0.16 * Math.sin((Math.PI * since) / 950) : 0;
      const kneeLeft = since >= 760 && since < 840 ? 0.12 : 0;
      const kneeRight = since >= 840 && since < 885 ? 0.12 : 0;
      const base = pose(t, { kneeLeft, kneeRight });
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.15 - rise })) };
    }, 18_000);
    expect(lateDescent.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0)).toEqual([]);
  });

  it('preserves pre-jump 200 spm pace during the landing refill of a bounce sprint', () => {
    const results = drive((t) => {
      const jumping = t > 4000 && t < 4500;
      const rise = jumping
        ? 0.7 * Math.sin((Math.PI * (t - 4000)) / 500)
        : 0.09 * Math.sin((2 * Math.PI * (200 / 60) * t) / 1000);
      return poseWithHipBounce(t, 0.15 - rise * WIDTH);
    }, 6000);
    expect(results.some((r) => r.events.some((e) => e.type === 'jump'))).toBe(true);
    const afterJump = results.filter((r) => r.time >= 4000 && r.time <= 5800);
    expect(Math.min(...afterJump.map((r) => r.controls.cadenceSpm))).toBeGreaterThan(185);
  });
});

describe('speed ranking through the pipeline', () => {
  // A run whose cadence both channels see: alternating knees corroborate the shoulder rhythm, so
  // a sprint with barely any bounce keeps its speed instead of sinking below a slower run.
  function kneeCorroboratedRun(spm: number, bounceSw: number) {
    return (t: number) => {
      const stepMs = 60_000 / spm;
      const lift = 0.12 * Math.sin((2 * Math.PI * t) / (2 * stepMs));
      const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      const bounce = bounceSw * 0.14 * Math.sin((2 * Math.PI * t) / stepMs);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - bounce })) };
    };
  }

  it('ranks a light-bouncing 288 spm run above a steady 144 spm run', () => {
    const fast = drive(kneeCorroboratedRun(288, 0.004), 9000).at(-1)!;
    const slow = drive(kneeCorroboratedRun(144, 0.02), 9000).at(-1)!;

    expect(slow.continuous.smoothedSpeedMps).toBeGreaterThan(1);
    expect(fast.locomotion.cadenceSpm).toBeGreaterThan(slow.locomotion.cadenceSpm * 1.8);
    expect(fast.continuous.smoothedSpeedMps).toBeGreaterThan(slow.continuous.smoothedSpeedMps);
  });
});
