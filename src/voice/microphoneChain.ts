import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
// Vite bundles the worklet (and what it imports) into its own file and gives back the URL.
import rnnoiseWorkletUrl from './rnnoise.worklet.ts?worker&url';

/** The only rate RNNoise works at. */
export const VOICE_SAMPLE_RATE = 48_000;
/** A suppressor that is not processing by then is given up on. */
export const SUPPRESSOR_TIMEOUT_MS = 5_000;
/** Cuts the thuds of running in place, which sit below the voice. */
export const MIC_HIGHPASS_HZ = 90;

export interface CompressorSettings {
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
}

export const MIC_COMPRESSOR: CompressorSettings = {
  threshold: -24,
  knee: 24,
  ratio: 3,
  attack: 0.005,
  release: 0.25,
};

export interface MicrophoneChain {
  /** The processed audio, to be sent instead of the captured one. */
  readonly stream: MediaStream;
  /** False when there is no noise suppression: it was turned off or the browser cannot run it. */
  readonly suppressed: boolean;
  dispose(): void;
}

export function createCompressor(context: AudioContext, settings: CompressorSettings): DynamicsCompressorNode {
  const node = context.createDynamicsCompressor();
  for (const key of ['threshold', 'knee', 'ratio', 'attack', 'release'] as const) node[key].value = settings[key];
  return node;
}

/** Reuses the validated WASM binary and registered worklet module across mic toggles on the same context. */
const preparedSuppressor = new WeakMap<AudioContext, Promise<ArrayBuffer>>();

/** Undefined when the browser cannot run RNNoise; the rest of the chain works without it. */
async function createSuppressor(context: AudioContext): Promise<AudioWorkletNode | undefined> {
  if (!context.audioWorklet || context.sampleRate !== VOICE_SAMPLE_RATE) return undefined;
  try {
    // Imported on demand: the library needs AudioWorkletNode to exist as soon as it is loaded.
    const { loadRnnoise, RnnoiseWorkletNode } = await import('@sapphi-red/web-noise-suppressor');
    let preparing = preparedSuppressor.get(context);
    if (!preparing) {
      const worklet = context.audioWorklet;
      preparing = Promise.all([
        loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl }),
        worklet.addModule(rnnoiseWorkletUrl),
      ]).then(([binary]) => {
        // An error page instead of the file would otherwise only show as silence.
        if (!WebAssembly.validate(binary)) throw new Error('RNNoise WASM is not valid');
        return binary;
      });
      preparedSuppressor.set(context, preparing);
      preparing.catch(() => {
        if (preparedSuppressor.get(context) === preparing) preparedSuppressor.delete(context);
      });
    }
    const wasmBinary = await preparing;
    const node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary });
    node.channelCount = 1;
    node.channelCountMode = 'explicit';
    return node;
  } catch (error) {
    console.warn('Voice noise suppression unavailable', error);
    return undefined;
  }
}

/** Resolves to false if the processor does not report in time or is aborted. The node must already be connected. */
function whenReady(node: AudioWorkletNode, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      node.port.onmessage = node.onprocessorerror = null;
      resolve(ready);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(finish, SUPPRESSOR_TIMEOUT_MS, false);
    signal?.addEventListener('abort', onAbort, { once: true });
    node.port.onmessage = ({ data }) => data === 'ready' && finish(true);
    node.onprocessorerror = () => finish(false);
  });
}

/**
 * microphone -> highpass -> RNNoise -> compressor -> stream.
 * `suppress` false leaves RNNoise out. Rejects if the browser cannot build the chain.
 */
export async function createMicrophoneChain(
  context: AudioContext,
  input: MediaStream,
  suppress = true,
  signal?: AbortSignal,
): Promise<MicrophoneChain> {
  let suppressor = suppress ? await createSuppressor(context) : undefined;
  let disposed = false;
  const nodes: AudioNode[] = [];
  const keep = <T extends AudioNode>(node: T) => (nodes.push(node), node);

  const release = () => {
    if (!suppressor) return;
    suppressor.onprocessorerror = null;
    suppressor.port.postMessage('destroy');
    suppressor.disconnect();
    suppressor = undefined;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    release();
    for (const node of nodes) node.disconnect();
  };

  try {
    const source = keep(context.createMediaStreamSource(input));
    const highpass = keep(context.createBiquadFilter());
    highpass.type = 'highpass';
    highpass.frequency.value = MIC_HIGHPASS_HZ;
    const compressor = keep(createCompressor(context, MIC_COMPRESSOR));
    const output = keep(context.createMediaStreamDestination());
    source.connect(highpass);
    compressor.connect(output);

    const bypass = () => {
      highpass.disconnect();
      release();
      highpass.connect(compressor);
    };

    if (suppressor) {
      highpass.connect(suppressor);
      suppressor.connect(compressor);
      if (await whenReady(suppressor, signal)) {
        // A processor that crashed outputs silence from then on, so go around it.
        suppressor.onprocessorerror = () => {
          console.warn('Voice noise suppression stopped');
          bypass();
        };
      } else {
        if (!signal?.aborted) console.warn('Voice noise suppression did not start');
        bypass();
      }
    } else {
      highpass.connect(compressor);
    }

    return {
      stream: output.stream,
      get suppressed() {
        return suppressor !== undefined;
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
