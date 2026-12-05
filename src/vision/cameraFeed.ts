import { LOST_AFTER_MS } from '../detector/trackingGate.ts';

/** As long without a measured frame as without a good one: the player is gone. */
export const STALE_AFTER_MS = LOST_AFTER_MS;

/** Runs `frame` on every decoded camera frame until stopped, and tells whether those readings are still fresh. */
export function watchCamera(
  video: HTMLVideoElement,
  track: MediaStreamTrack,
  on: { frame(now: number): void; ended(): void; error?(error: unknown): void },
) {
  let measuredAt = -Infinity;
  let lastTimestampMs = -Infinity;
  let stopped = false;
  const next = (now: number) => {
    if (stopped) return;
    // Asked for first: a frame that is not ready, or one that throws, must not end the loop.
    request = video.requestVideoFrameCallback(next);
    if (video.readyState < 2 /* HAVE_CURRENT_DATA */ || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    // MediaPipe VIDEO mode requires strictly increasing timestamps across frames.
    const timestampMs = now > lastTimestampMs ? now : lastTimestampMs + 1;
    lastTimestampMs = timestampMs;
    if (on.error) {
      try {
        on.frame(timestampMs);
        measuredAt = performance.now();
      } catch (error) {
        on.error(error);
      }
      return;
    }
    on.frame(timestampMs);
    measuredAt = performance.now();
  };
  let request = video.requestVideoFrameCallback(next);
  const ended = () => {
    if (!stopped) on.ended();
  };
  track.addEventListener('ended', ended);
  return {
    stale: (now: number) => now - measuredAt >= STALE_AFTER_MS,
    stop(): void {
      if (stopped) return;
      stopped = true;
      video.cancelVideoFrameCallback(request);
      track.removeEventListener('ended', ended);
    },
  };
}
