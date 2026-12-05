import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Appearance } from '../src/game/characters.ts';
import type { RaceHud, RunnerTelemetry } from '../src/game/trailScene.ts';

type UpdateOptions = { dance: boolean; stopped: boolean; inspecting: boolean };

interface MockStage {
  readonly map: { length: number };
  distance: number;
  finished: boolean;
  restarts: number;
  disposed: boolean;
  jumps: number[];
  lastOptions?: UpdateOptions;
}

const sceneControl = vi.hoisted(() => {
  const control: {
    instances: MockStage[];
    loadImpl: () => Promise<void>;
  } = {
    instances: [],
    loadImpl: () => Promise.resolve(),
  };
  return control;
});

vi.mock('../src/game/trailScene.ts', () => {
  class TrailScene implements MockStage {
    readonly map = { length: 1300 };
    distance = 0;
    finished = false;
    restarts = 0;
    disposed = false;
    jumps: number[] = [];
    lastOptions?: UpdateOptions;
    finishConfirmed = true;
    readonly camera = {
      position: { x: 0, y: 0, z: 0 },
      getWorldDirection: (target: { x: number; z: number }) => {
        target.x = 0;
        target.z = -1;
        return target;
      },
    };

    constructor(_canvas: unknown, _onProgress?: (loaded: number, total: number) => void) {
      sceneControl.instances.push(this);
    }

    load(_appearance?: Appearance): Promise<void> {
      return sceneControl.loadImpl();
    }

    setAppearance(): void {}
    moveLane(): void {}

    restart(): void {
      this.restarts += 1;
      this.distance = 0;
      this.finished = false;
    }

    jumpTo(distance: number): void {
      this.jumps.push(distance);
      this.distance = distance;
      this.finished = false;
    }

    update(dt: number, telemetry: RunnerTelemetry, options: UpdateOptions): RaceHud {
      this.lastOptions = options;
      const speed =
        options.stopped || telemetry.trackingState === 'lost' || telemetry.trackingState === 'calibrating'
          ? 0
          : Math.max(0, telemetry.speedMps);
      if (!options.inspecting) {
        this.distance += speed * dt;
        this.finished ||= this.distance >= this.map.length;
      }
      return {
        distance: this.distance,
        speed,
        cadence: telemetry.cadenceSpm,
        place: 1,
        runners: 3,
        progress01: Math.min(1, this.distance / this.map.length),
        zone: 'Praça',
        finished: this.finished,
      };
    }

    localState() {
      return { s: this.distance, laneOffset: 0, speed: 0, dance: false, avatar: 0, finished: this.finished };
    }

    remotePosition = () => undefined;
    setRemote(): void {}
    removeRemote(): void {}
    setFinish(): void {}
    leftRoom(): void {}
    resize(): void {}
    stats() {
      return { drawCalls: 0, renderer: 'mock' };
    }
    dispose(): void {
      this.disposed = true;
    }
  }
  return { TrailScene };
});

vi.mock('../src/vision/createLandmarker.ts', () => ({ createPoseLandmarker: vi.fn() }));
vi.mock('../src/voice/proximityVoice.ts', () => ({ ProximityVoice: class {} }));

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  target: unknown;
  code?: string;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  persisted?: boolean;
  preventDefault: () => void;
}

class FakeEventTarget {
  private readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }

  emit(type: string, init: Partial<FakeEvent> = {}): void {
    const event: FakeEvent = { target: this, preventDefault: () => {}, ...init };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

let activeElement: FakeElement | undefined;

class FakeElement extends FakeEventTarget {
  readonly tagName: string;
  readonly id: string;
  hidden = false;
  disabled = false;
  textContent = '';
  innerHTML = '';
  value = '';
  title = '';
  srcObject: unknown = null;
  isContentEditable = false;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};

  constructor(tagName: string, id = '') {
    super();
    this.tagName = tagName;
    this.id = id;
  }

  click(): void {
    if (!this.disabled) this.emit('click');
  }

  focus(): void {
    activeElement = this;
  }

  pause(): void {}
}

const flushTasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('game.html race session (src/game.ts)', () => {
  let clock = 0;
  let rafId = 0;
  let rafCallbacks = new Map<number, (now: number) => void>();
  let elements = new Map<string, FakeElement>();
  let fakeWindow: FakeEventTarget;
  let body: FakeElement;
  let initialSearch = '';

  const el = (id: string): FakeElement => {
    const found = elements.get(id);
    if (!found) throw new Error(`missing fake element #${id}`);
    return found;
  };

  const stepFrame = (advanceMs = 80): void => {
    clock += advanceMs;
    const due = [...rafCallbacks.values()];
    rafCallbacks.clear();
    due.forEach((callback) => callback(clock));
  };

  const stepFrames = (count: number, advanceMs = 80): void => {
    for (let i = 0; i < count; i += 1) stepFrame(advanceMs);
  };

  const pressSpaceOnCanvas = (): void => {
    fakeWindow.emit('keydown', { code: 'Space', target: el('trail-canvas') });
  };

  const releaseSpace = (): void => {
    fakeWindow.emit('keyup', { code: 'Space', target: el('trail-canvas') });
  };

  const boot = async (search = ''): Promise<MockStage> => {
    initialSearch = search;
    (location as { search: string }).search = search;
    await import('../src/game.ts');
    await flushTasks();
    const stage = sceneControl.instances[0];
    if (!stage) throw new Error('TrailScene was not constructed');
    return stage;
  };

  beforeEach(() => {
    vi.resetModules();
    clock = 0;
    rafId = 0;
    rafCallbacks = new Map();
    activeElement = undefined;
    sceneControl.instances = [];
    sceneControl.loadImpl = () => Promise.resolve();

    body = new FakeElement('BODY');
    elements = new Map([
      ['trail-canvas', new FakeElement('CANVAS', 'trail-canvas')],
      ['camera-video', new FakeElement('VIDEO', 'camera-video')],
      ['walk-debug', new FakeElement('DIV', 'walk-debug')],
      ['character-choice', new FakeElement('SELECT', 'character-choice')],
      ['camera-button', new FakeElement('BUTTON', 'camera-button')],
      ['finish-button', new FakeElement('BUTTON', 'finish-button')],
      ['start-screen', new FakeElement('DIV', 'start-screen')],
      ['start-subtitle', new FakeElement('P', 'start-subtitle')],
      ['start-button', new FakeElement('BUTTON', 'start-button')],
    ]);
    el('start-screen').hidden = true;
    el('start-button').disabled = true;
    el('camera-button').disabled = true;
    el('finish-button').disabled = true;
    el('character-choice').disabled = true;
    activeElement = el('trail-canvas');

    fakeWindow = new FakeEventTarget();
    const fakeDocument = {
      body,
      hidden: false,
      get activeElement() {
        return activeElement;
      },
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: () => [],
    };

    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('location', { search: initialSearch, protocol: 'http:', host: 'localhost' });
    vi.stubGlobal('HTMLElement', FakeElement);
    vi.stubGlobal('requestAnimationFrame', (callback: (now: number) => void) => {
      rafCallbacks.set(++rafId, callback);
      return rafId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => void rafCallbacks.delete(id));
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns to a stopped start screen after finishing instead of dancing with the camera locked in front', async () => {
    const stage = await boot();
    stage.map.length = 20;
    expect(el('start-screen').hidden).toBe(true);
    expect(el('finish-button').disabled).toBe(false);
    expect(el('camera-button').disabled).toBe(false);
    expect(el('character-choice').disabled).toBe(false);

    pressSpaceOnCanvas();
    for (let i = 0; i < 100 && !stage.finished; i += 1) stepFrame();
    expect(stage.finished).toBe(true);
    releaseSpace();

    // The 200 ms photo-finish settle still dances at the line before resetting.
    stepFrames(2);
    expect(stage.lastOptions?.dance).toBe(true);
    expect(el('start-screen').hidden).toBe(true);

    stepFrames(2);
    expect(el('start-screen').hidden).toBe(false);
    expect(el('start-subtitle').textContent).toContain('Corrida concluída');
    expect(activeElement).toBe(el('start-button'));
    expect(stage.distance).toBe(0);
    expect(stage.finished).toBe(false);

    stepFrames(5);
    expect(stage.lastOptions).toMatchObject({ stopped: true, dance: false });
    expect(stage.distance).toBe(0);

    // Holding Space behind the start screen must not run the next race early.
    pressSpaceOnCanvas();
    stepFrames(5);
    expect(stage.distance).toBe(0);
    releaseSpace();

    el('start-button').click();
    expect(el('start-screen').hidden).toBe(true);
    expect(activeElement).toBe(el('trail-canvas'));

    pressSpaceOnCanvas();
    stepFrames(3);
    expect(stage.distance).toBeGreaterThan(0);
  });

  it('jumps to the scene map length with the finish shortcut even when it exceeds nominal TRAIL_LENGTH', async () => {
    const stage = await boot();
    // TrailMap.length comes from curve arc-length integration and need not equal 1300 exactly.
    stage.map.length = 1300.5;

    el('finish-button').click();
    expect(stage.jumps).toEqual([1300.5]);
    expect(activeElement).toBe(el('trail-canvas'));

    stepFrame();
    expect(stage.finished).toBe(true);
    stepFrames(4);
    expect(el('start-screen').hidden).toBe(false);
    expect(stage.distance).toBe(0);
  });

  it('keeps start and finish controls disabled while loading and after a load failure', async () => {
    let rejectLoad!: (reason: Error) => void;
    sceneControl.loadImpl = () =>
      new Promise<void>((_resolve, reject) => {
        rejectLoad = reject;
      });

    const stage = await boot();
    expect(el('start-button').disabled).toBe(true);
    expect(el('finish-button').disabled).toBe(true);
    expect(el('camera-button').disabled).toBe(true);
    expect(el('character-choice').disabled).toBe(true);

    el('finish-button').click();
    expect(stage.jumps).toEqual([]);

    rejectLoad(new Error('missing glb'));
    await flushTasks();
    expect(el('start-button').disabled).toBe(true);
    expect(el('finish-button').disabled).toBe(true);
    expect(rafCallbacks.size).toBe(0);
  });

  it('does not enable controls or start the loop when the page is disposed mid-load', async () => {
    let resolveLoad!: () => void;
    sceneControl.loadImpl = () =>
      new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });

    const stage = await boot();
    fakeWindow.emit('pagehide', { persisted: false });
    resolveLoad();
    await flushTasks();

    expect(stage.disposed).toBe(true);
    expect(el('start-button').disabled).toBe(true);
    expect(el('finish-button').disabled).toBe(true);
    expect(rafCallbacks.size).toBe(0);
  });

  it('never opens the start screen from the finish shortcut in map preview mode', async () => {
    const stage = await boot('?trailPreview=1');
    el('finish-button').click();
    stepFrames(10);

    expect(stage.lastOptions?.inspecting).toBe(true);
    expect(stage.finished).toBe(false);
    expect(el('start-screen').hidden).toBe(true);
  });
});
