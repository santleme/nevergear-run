/**
 * The library's processor loads its WASM in the background, outputs silence until then and reports
 * nothing if it fails. This wraps its registration so that it posts `ready` once it can process.
 * Relies on the `processor` field of @sapphi-red/web-noise-suppressor, pinned to an exact version.
 * Must be imported before the library's worklet.
 */
type ProcessorClass = new (options: unknown) => {
  readonly port: MessagePort;
  processor?: unknown;
  process(...args: unknown[]): boolean;
};

const scope = globalThis as unknown as { registerProcessor(name: string, processor: ProcessorClass): void };
const register = scope.registerProcessor.bind(scope);

scope.registerProcessor = (name, Base) =>
  register(
    name,
    class extends Base {
      private announced = false;
      override process(...args: unknown[]): boolean {
        if (!this.announced && this.processor) {
          this.announced = true;
          this.port.postMessage('ready');
        }
        return super.process(...args);
      }
    },
  );

export {};
