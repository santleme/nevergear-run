import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STALE_AFTER_MS, watchCamera } from '../src/vision/cameraFeed.ts';

let clock = 0;
beforeEach(() => void vi.spyOn(performance, 'now').mockImplementation(() => clock));
afterEach(() => void vi.restoreAllMocks());

function rig(frame: (now: number) => void = () => {}, error?: (err: unknown) => void) {
  const pending = new Map<number, (now: number) => void>();
  let handle = 0;
  let endings = 0;
  const video = {
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    requestVideoFrameCallback: (callback: (now: number) => void) => (pending.set(++handle, callback), handle),
    cancelVideoFrameCallback: (id: number) => void pending.delete(id),
  };
  const track = new EventTarget();
  const feed = watchCamera(video as unknown as HTMLVideoElement, track as MediaStreamTrack, {
    frame,
    ended: () => void (endings += 1),
    ...(error ? { error } : {}),
  });
  const deliver = (now: number) => {
    clock = now;
    const due = [...pending.values()];
    pending.clear();
    due.forEach((callback) => callback(now));
  };
  return { video, track, feed, deliver, pending, endings: () => endings };
}

describe('camera feed', () => {
  it('goes stale when frames stop and recovers when they return', () => {
    const { feed, deliver } = rig();
    expect(feed.stale(0)).toBe(true);
    deliver(1000);
    expect(feed.stale(1000 + STALE_AFTER_MS - 1)).toBe(false);
    expect(feed.stale(1000 + STALE_AFTER_MS)).toBe(true);
    deliver(5000);
    expect(feed.stale(5001)).toBe(false);
  });

  it('keeps listening through a frame that is not ready', () => {
    const seen: number[] = [];
    const { video, deliver } = rig((now) => void seen.push(now));
    video.readyState = 1;
    deliver(1);
    video.readyState = 4;
    deliver(2);
    expect(seen).toEqual([2]);
  });

  it('keeps listening after a frame that threw, which does not count as measured', () => {
    let broken = true;
    const { feed, deliver } = rig(() => {
      if (broken) throw new Error('detector failed');
    });
    expect(() => deliver(1)).toThrow('detector failed');
    expect(feed.stale(2)).toBe(true);
    broken = false;
    deliver(3);
    expect(feed.stale(4)).toBe(false);
  });

  it('reports a track that ended, and nothing once stopped', () => {
    const { track, feed, pending, endings } = rig();
    track.dispatchEvent(new Event('ended'));
    expect(endings()).toBe(1);
    feed.stop();
    track.dispatchEvent(new Event('ended'));
    expect(endings()).toBe(1);
    expect(pending.size).toBe(0);
  });

  it('skips zero-sized decoded frames', () => {
    const seen: number[] = [];
    const { video, deliver } = rig((now) => void seen.push(now));
    video.videoWidth = 0;
    deliver(10);
    video.videoWidth = 1280;
    video.videoHeight = 0;
    deliver(20);
    video.videoHeight = 720;
    deliver(30);
    expect(seen).toEqual([30]);
  });

  it('enforces strictly increasing frame timestamps', () => {
    const seen: number[] = [];
    const { deliver } = rig((now) => void seen.push(now));
    deliver(100);
    deliver(100);
    deliver(95);
    deliver(105);
    expect(seen).toEqual([100, 101, 102, 105]);
  });

  it('routes thrown frame errors to on.error without marking the frame measured', () => {
    const errors: unknown[] = [];
    const { feed, deliver } = rig(
      () => {
        throw new Error('boom');
      },
      (err) => void errors.push(err),
    );
    deliver(50);
    expect(errors).toHaveLength(1);
    expect(feed.stale(51)).toBe(true);
  });
});
