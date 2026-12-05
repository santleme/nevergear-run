import { afterEach, describe, expect, it, vi } from 'vitest';

describe('rnnoiseReady worklet wrapper', () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('posts ready exactly once after the underlying processor is created', async () => {
    const registered = new Map<string, new (options?: unknown) => { processor?: unknown; port: { postMessage: ReturnType<typeof vi.fn> }; process(): boolean }>();
    vi.stubGlobal('registerProcessor', (name: string, ctor: never) => {
      registered.set(name, ctor);
    });

    await import('../src/voice/rnnoiseReady.ts');

    const postMessage = vi.fn();
    let baseCalls = 0;
    class FakeProcessor {
      readonly port = { postMessage } as unknown as MessagePort;
      processor?: object;
      process(): boolean {
        baseCalls += 1;
        return true;
      }
    }

    (globalThis as unknown as { registerProcessor(name: string, ctor: typeof FakeProcessor): void }).registerProcessor(
      'rnnoise',
      FakeProcessor,
    );
    const Wrapped = registered.get('rnnoise')!;
    const instance = new Wrapped();

    expect(instance.process()).toBe(true);
    expect(postMessage).not.toHaveBeenCalled();

    instance.processor = {};
    expect(instance.process()).toBe(true);
    expect(instance.process()).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith('ready');
    expect(baseCalls).toBe(3);
  });
});
