/**
 * Keeps transient navigation pause (bfcache `pagehide` with `persisted = true`) separate from
 * irreversible resource teardown, resuming rendering on a persisted `pageshow`.
 */
export function bindPageLifecycle(
  target: Pick<Window, 'addEventListener'>,
  handlers: {
    pause(): void;
    resume(): void;
    dispose(): void;
  },
): void {
  let disposed = false;
  target.addEventListener('pagehide', (event) => {
    handlers.pause();
    if (!event.persisted && !disposed) {
      disposed = true;
      handlers.dispose();
    }
  });
  target.addEventListener('pageshow', (event) => {
    if (event.persisted && !disposed) handlers.resume();
  });
}
