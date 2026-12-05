import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MASTER_LIMITER, ProximityVoice, RETRY_AFTER_MS } from '../src/voice/proximityVoice.ts';
import {
  MIC_COMPRESSOR,
  MIC_HIGHPASS_HZ,
  SUPPRESSOR_TIMEOUT_MS,
  VOICE_SAMPLE_RATE,
} from '../src/voice/microphoneChain.ts';
import { preferOpusVoice } from '../src/voice/opus.ts';
import {
  AIR_CUTOFF_FAR_HZ,
  AIR_CUTOFF_NEAR_HZ,
  applyOcclusion,
  computeAirAbsorptionHz,
  distanceBetween,
  forwardFromYaw,
  isOutOfRange,
  OCCLUDED_CUTOFF_HZ,
  OCCLUDED_GAIN,
  proximityGain,
  sanitizeConfig,
  VOICE_CONE,
} from '../src/voice/spatial.ts';
import type { MultiplayerVoiceBridge, PeersUpdate, PlayerPose3D, VoiceSignal } from '../src/voice/types.ts';

const origin: PlayerPose3D = { x: 0, y: 0, z: 0 };
const config = { refDistance: 2, maxDistance: 12, rolloffFactor: 1 };

describe('spatial', () => {
  it('attenuates linearly between refDistance and maxDistance', () => {
    expect(proximityGain(7, config)).toBeCloseTo(0.5);
    expect(proximityGain(4, config)).toBeGreaterThan(proximityGain(9, config));
    expect(proximityGain(12, { ...config, rolloffFactor: 0.5 })).toBeCloseTo(0.5);
  });

  it('clamps outside the limits', () => {
    for (const d of [0, 1, 2]) expect(proximityGain(d, config)).toBe(1);
    for (const d of [12, 500, Infinity]) expect(proximityGain(d, config)).toBe(0);
  });

  it('survives NaN, zero distance and broken configs', () => {
    expect(distanceBetween(origin, origin)).toBe(0);
    expect(distanceBetween(origin, { x: NaN, y: 0, z: 0 })).toBe(Infinity);
    expect(proximityGain(NaN, config)).toBe(0);
    expect(proximityGain(0, { refDistance: 0, maxDistance: 0, rolloffFactor: NaN })).toBe(1);
    const fixed = sanitizeConfig({ refDistance: -1, maxDistance: NaN, rolloffFactor: 7 });
    expect(fixed).toEqual({ refDistance: 0, maxDistance: 20, rolloffFactor: 1 });
    expect(forwardFromYaw(NaN).z).toBe(-1);
  });

  it('lowers the air cutoff smoothly with distance', () => {
    for (const d of [0, 2]) expect(computeAirAbsorptionHz(d, config)).toBe(AIR_CUTOFF_NEAR_HZ);
    for (const d of [12, 500, Infinity, NaN]) expect(computeAirAbsorptionHz(d, config)).toBeCloseTo(AIR_CUTOFF_FAR_HZ);
    expect(computeAirAbsorptionHz(7, config)).toBeCloseTo(Math.sqrt(AIR_CUTOFF_NEAR_HZ * AIR_CUTOFF_FAR_HZ));
    const curve = [3, 5, 7, 9, 11].map((d) => computeAirAbsorptionHz(d, config));
    expect(curve).toEqual([...curve].sort((a, b) => b - a));
  });

  it('leaves range past 22 m and comes back only under 18 m', () => {
    expect([20, 22, 22.01].map((d) => isOutOfRange(false, d))).toEqual([false, false, true]);
    expect([20, 18, 17.99].map((d) => isOutOfRange(true, d))).toEqual([true, true, false]);
    expect([isOutOfRange(false, Infinity), isOutOfRange(false, NaN)]).toEqual([true, true]);
    expect(isOutOfRange(true, 9, config, 100)).toBe(true);
    expect(isOutOfRange(true, 5, config, 100)).toBe(false);
  });

  it('turns yaw into a facing vector, 0 toward -Z and growing to the left', () => {
    const rounded = (yaw: number) => Object.values(forwardFromYaw(yaw)).map((v) => Math.round(v) + 0);
    expect(rounded(0)).toEqual([0, 0, -1]);
    expect(rounded(Math.PI / 2)).toEqual([-1, 0, 0]);
    expect(rounded(Math.PI)).toEqual([0, 0, 1]);
    expect(rounded(-Math.PI / 2)).toEqual([1, 0, 0]);
  });

  it('combines occlusion with the air cutoff', () => {
    expect(applyOcclusion(10_000, 0)).toEqual({ cutoffHz: 10_000, gain: 1 });
    expect(applyOcclusion(10_000, 1).cutoffHz).toBeCloseTo(OCCLUDED_CUTOFF_HZ);
    expect(applyOcclusion(10_000, 1).gain).toBeCloseTo(OCCLUDED_GAIN);
    const half = applyOcclusion(10_000, 0.5);
    expect(half.cutoffHz).toBeCloseTo(Math.sqrt(10_000 * OCCLUDED_CUTOFF_HZ));
    expect(applyOcclusion(500, 1).cutoffHz).toBe(500);
    expect(applyOcclusion(10_000, 9)).toEqual(applyOcclusion(10_000, 1));
    expect(applyOcclusion(10_000, NaN).gain).toBe(1);
  });
});

const param = () => ({
  value: 0,
  setValueAtTime(v: number) { this.value = v; },
  setTargetAtTime(v: number) { this.value = v; },
  cancelScheduledValues() {},
});

class FakeNode {
  connected = false;
  positionX = param();
  positionY = param();
  positionZ = param();
  orientationX = param();
  orientationY = param();
  orientationZ = param();
  frequency = param();
  gain = param();
  type = '';
  panningModel = '';
  threshold = param();
  knee = param();
  ratio = param();
  attack = param();
  release = param();
  stream?: unknown;
  coneInnerAngle = 360;
  coneOuterAngle = 360;
  coneOuterGain = 0;
  targets: unknown[] = [];
  onprocessorerror: (() => void) | null = null;
  messages: unknown[] = [];
  port = { postMessage: (message: unknown) => void this.messages.push(message) };
  connect(target?: unknown) { this.connected = true; this.targets.push(target); }
  disconnect() { this.connected = false; this.targets = []; }
}

class FakeContext {
  static last: FakeContext;
  closed = false;
  destination = {};
  panners: FakeNode[] = [];
  sources: FakeNode[] = [];
  listener = Object.fromEntries(
    ['positionX', 'positionY', 'positionZ', 'forwardX', 'forwardY', 'forwardZ', 'upX', 'upY', 'upZ'].map((k) => [k, param()]),
  );
  readonly options?: AudioContextOptions;
  constructor(options?: AudioContextOptions) {
    this.options = options;
    FakeContext.last = this;
  }
  state = 'suspended';
  currentTime = 0;
  sampleRate = 48_000;
  filters: FakeNode[] = [];
  gains: FakeNode[] = [];
  compressors: FakeNode[] = [];
  worklets: FakeWorkletNode[] = [];
  modules: string[] = [];
  audioWorklet: { addModule(url: string): Promise<void> } | undefined = {
    addModule: async (url) => void this.modules.push(url),
  };
  outputs: FakeNode[] = [];
  createBiquadFilter() { const n = new FakeNode(); this.filters.push(n); return n; }
  createGain() { const n = new FakeNode(); this.gains.push(n); return n; }
  createDynamicsCompressor() { const n = new FakeNode(); this.compressors.push(n); return n; }
  createMediaStreamDestination() {
    const n = new FakeNode();
    const track = { enabled: true, stop: () => {} };
    n.stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    this.outputs.push(n);
    return n;
  }
  async resume() { this.state = 'running'; }
  async close() { this.closed = true; }
  createPanner() { const n = new FakeNode(); this.panners.push(n); return n; }
  createMediaStreamSource() { const n = new FakeNode(); this.sources.push(n); return n; }
}

class FakeConnection {
  static all: FakeConnection[] = [];
  closed = false;
  connectionState = 'new';
  signalingState = 'stable';
  localDescription: { sdp: string } | null = null;
  candidates: RTCIceCandidateInit[] = [];
  onicecandidate: unknown = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: unknown) => void) | null = null;
  private remote = false;
  constructor() { FakeConnection.all.push(this); }
  senders: { replaced: unknown[]; replaceTrack(track: unknown): Promise<void> }[] = [];
  transceivers: { direction: string; sender: FakeConnection['senders'][number]; receiver: { track: { kind: string } } }[] = [];
  addTransceiver(kind: string, { direction }: { direction: string }) {
    const sender = { replaced: [] as unknown[], async replaceTrack(next: unknown) { this.replaced.push(next); } };
    this.senders.push(sender);
    const transceiver = { direction, sender, receiver: { track: { kind } } };
    this.transceivers.push(transceiver);
    return transceiver;
  }
  getTransceivers() { return this.transceivers; }
  async createOffer() { return { type: 'offer', sdp: 'o' }; }
  async createAnswer() { return { type: 'answer', sdp: 'a' }; }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(d: { type: string }) {
    if (d.type === 'offer' && !this.transceivers.length) this.addTransceiver('audio', { direction: 'recvonly' });
    this.remote = true;
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(c: RTCIceCandidateInit) {
    if (!this.remote) throw new Error('no remote description');
    this.candidates.push(c);
  }
  getReceivers() { return []; }
  close() { this.closed = true; }
  become(state: string) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

class FakeBridge implements MultiplayerVoiceBridge {
  sent: [string, VoiceSignal][] = [];
  signal?: (from: string, signal: VoiceSignal) => void;
  update?: (update: PeersUpdate) => void;
  readonly localPlayerId: string;
  constructor(localPlayerId: string) {
    this.localPlayerId = localPlayerId;
  }
  sendSignal(to: string, signal: VoiceSignal) { this.sent.push([to, signal]); }
  onSignal(handler: (from: string, signal: VoiceSignal) => void) { this.signal = handler; return () => { this.signal = undefined; }; }
  onPeersUpdate(handler: (update: PeersUpdate) => void) { this.update = handler; return () => { this.update = undefined; }; }
  peers(entries: Record<string, PlayerPose3D>) { this.update?.({ local: origin, peers: new Map(Object.entries(entries)) }); }
}

class FakeWorkletNode extends FakeNode {
  static starts = true;
  channelCount = 2;
  channelCountMode = 'max';
  readonly name: string;
  readonly options: { processorOptions: { maxChannels: number } };
  constructor(context: FakeContext, name: string, options: { processorOptions: { maxChannels: number } }) {
    super();
    this.name = name;
    this.options = options;
    context.worklets.push(this);
    const port = this.port as { onmessage?: (event: { data: string }) => void };
    if (FakeWorkletNode.starts) setImmediate(() => port.onmessage?.({ data: 'ready' }));
  }
}

/** Header of an empty WASM module. */
const WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('ProximityVoice', () => {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn();
  const sinks: { srcObject: unknown; removed: boolean }[] = [];

  beforeEach(() => {
    FakeConnection.all = [];
    sinks.length = 0;
    track.enabled = true;
    track.stop.mockClear();
    getUserMedia.mockReset().mockResolvedValue(stream);
    vi.stubGlobal('AudioContext', FakeContext);
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    FakeWorkletNode.starts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(WASM)));
    vi.stubGlobal('RTCPeerConnection', FakeConnection);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('document', {
      body: { append: () => {} },
      createElement: () => {
        const sink = { srcObject: null, removed: false, play: async () => {}, remove() { this.removed = true; } };
        sinks.push(sink);
        return sink;
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const sent = () => (FakeContext.last.outputs[0]!.stream as typeof stream).getAudioTracks();

  /** A joined player hearing peer `b`, with the nodes of that voice. */
  async function hearing(pose: PlayerPose3D) {
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: pose });
    await settle();
    const context = FakeContext.last;
    const first = { filter: context.filters.length, gain: context.gains.length, source: context.sources.length };
    FakeConnection.all.at(-1)!.ontrack!({ track, streams: [stream] });
    return {
      bridge,
      voice,
      source: context.sources[first.source]!,
      filter: context.filters[first.filter]!,
      gain: context.gains[first.gain]!,
      panner: context.panners[0]!,
    };
  }

  async function joined(id = 'a') {
    const bridge = new FakeBridge(id);
    const voice = new ProximityVoice(bridge);
    await voice.resume();
    return { bridge, voice };
  }

  it('asks only for audio, with echo cancellation and no automatic gain', async () => {
    await joined();
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: { ideal: 48_000 },
        sampleSize: { ideal: 16 },
      },
      video: false,
    });
  });

  it('runs the audio at 48 kHz', async () => {
    await joined();
    expect([VOICE_SAMPLE_RATE, FakeContext.last.options]).toEqual([
      48_000,
      { sampleRate: 48_000 },
    ]);
  });

  it('uses the default rate when 48 kHz is refused', async () => {
    vi.stubGlobal('AudioContext', class extends FakeContext {
      constructor(options?: AudioContextOptions) {
        if (options?.sampleRate) throw new Error('NotSupportedError');
        super(options);
      }
    });
    const { voice } = await joined();
    expect(FakeContext.last.options).toBeUndefined();
    expect(voice.microphoneProcessing).toBe('on');
  });

  it('pans voices with equalpower', async () => {
    const { panner } = await hearing(origin);
    expect(panner.panningModel).toBe('equalpower');
  });

  it('offers only from the lower id', async () => {
    const low = await joined('a');
    low.bridge.peers({ b: origin });
    low.bridge.peers({ b: origin });
    await settle();
    expect(low.voice.peerCount).toBe(1);
    expect(low.bridge.sent.map(([, s]) => s.type)).toEqual(['offer']);

    const high = await joined('b');
    high.bridge.peers({ a: origin });
    await settle();
    expect(high.voice.peerCount).toBe(0);
    expect(high.bridge.sent).toEqual([]);
  });

  it('queues candidates until the remote description, even ones that beat the offer', async () => {
    const { bridge } = await joined('b');
    bridge.peers({ a: origin });
    bridge.signal!('a', { type: 'ice-candidate', connectionId: '1', candidate: { candidate: 'early' } });
    bridge.signal!('a', { type: 'offer', connectionId: '1', sdp: 'o' });
    bridge.signal!('a', { type: 'ice-candidate', connectionId: '1', candidate: { candidate: 'during' } });
    bridge.signal!('a', { type: 'ice-candidate', connectionId: 'old', candidate: { candidate: 'stale' } });
    await settle();
    expect(FakeConnection.all[0]!.candidates.map((c) => c.candidate)).toEqual(['early', 'during']);
    expect(bridge.sent.map(([, s]) => s.type)).toEqual(['answer']);
  });

  it('holds candidates on the offering side until the answer', async () => {
    const { bridge } = await joined('a');
    bridge.peers({ b: origin });
    await settle();
    const { connectionId } = bridge.sent[0]![1];
    bridge.signal!('b', { type: 'ice-candidate', connectionId, candidate: { candidate: 'c' } });
    await settle();
    expect(FakeConnection.all[0]!.candidates).toEqual([]);
    bridge.signal!('b', { type: 'answer', connectionId, sdp: 'a' });
    await settle();
    expect(FakeConnection.all[0]!.candidates).toHaveLength(1);
  });

  it('plays a voice only while its position is usable and releases it when the peer leaves', async () => {
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: { x: 3, y: 0, z: -1 } });
    await settle();
    FakeConnection.all[0]!.ontrack!({ track, streams: [stream] });
    const panner = FakeContext.last.panners[0]!;
    expect([panner.connected, panner.positionX.value, panner.positionZ.value]).toEqual([true, 3, -1]);
    bridge.peers({ b: { x: NaN, y: 0, z: 0 } });
    expect(panner.connected).toBe(false);
    bridge.peers({ b: origin });
    expect(panner.connected).toBe(true);

    bridge.peers({});
    expect(voice.peerCount).toBe(0);
    expect(FakeConnection.all[0]!.closed).toBe(true);
    expect(panner.connected).toBe(false);
    expect([...FakeContext.last.sources.slice(1), ...FakeContext.last.filters.slice(1)].some((n) => n.connected)).toBe(false);
    expect(sinks[0]).toMatchObject({ srcObject: null, removed: true });
  });

  it('ignores an offer from a player without a known position, so the microphone never reaches them', async () => {
    const { bridge, voice } = await joined('b');
    bridge.signal!('a', { type: 'offer', connectionId: '1', sdp: 'o' });
    bridge.signal!('a', { type: 'ice-candidate', connectionId: '1', candidate: { candidate: 'c' } });
    await settle();
    expect([FakeConnection.all, bridge.sent, voice.peerCount]).toEqual([[], [], 0]);
    bridge.peers({ a: origin });
    bridge.signal!('a', { type: 'offer', connectionId: '2', sdp: 'o' });
    await settle();
    expect(bridge.sent.map(([, s]) => s.type)).toEqual(['answer']);
  });

  it('answers while the microphone prompt is open and sends the microphone once granted', async () => {
    let grant!: (value: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => { grant = resolve; }));
    const bridge = new FakeBridge('b');
    const resuming = new ProximityVoice(bridge).resume();
    bridge.peers({ a: origin });
    bridge.signal!('a', { type: 'offer', connectionId: '1', sdp: 'o' });
    await settle();
    expect(bridge.sent.map(([, s]) => s.type)).toEqual(['answer']);
    const { replaced } = FakeConnection.all[0]!.senders[0]!;
    expect(replaced).toEqual([null]);
    grant(stream);
    await resuming;
    expect(replaced).toEqual([null, sent()[0]]);
  });

  it('listens without asking for the microphone until it is turned on, and releases it when turned off', async () => {
    const bridge = new FakeBridge('a');
    const voice = new ProximityVoice(bridge, { microphone: false });
    await voice.resume();
    bridge.peers({ b: origin });
    await settle();
    const { direction, sender } = FakeConnection.all[0]!.transceivers[0]!;
    expect([getUserMedia.mock.calls, voice.microphone, direction, sender.replaced]).toEqual([[], 'off', 'sendrecv', [null]]);
    await voice.setMicrophone(true);
    expect([voice.microphone, sender.replaced]).toEqual(['on', [null, sent()[0]]]);
    await voice.setMicrophone(false);
    expect([voice.microphone, sender.replaced.at(-1)]).toEqual(['off', null]);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeConnection.all).toHaveLength(1);
  });

  it('replaces a connection that stays down and keeps a connected one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { bridge } = await joined('a');
    bridge.peers({ b: origin });
    vi.advanceTimersByTime(RETRY_AFTER_MS);
    bridge.peers({ b: origin });
    expect(FakeConnection.all.map((c) => c.closed)).toEqual([true, false]);
    FakeConnection.all[1]!.become('connected');
    vi.advanceTimersByTime(RETRY_AFTER_MS * 3);
    bridge.peers({ b: origin });
    expect(FakeConnection.all).toHaveLength(2);
  });

  it('lets a new offer from the same player replace the old connection', async () => {
    const { bridge, voice } = await joined('b');
    bridge.peers({ a: origin });
    bridge.signal!('a', { type: 'offer', connectionId: '1', sdp: 'o' });
    await settle();
    bridge.signal!('a', { type: 'offer', connectionId: '2', sdp: 'o' });
    await settle();
    expect(FakeConnection.all.map((c) => c.closed)).toEqual([true, false]);
    expect(voice.peerCount).toBe(1);
  });

  it('listens only when the microphone is denied', async () => {
    getUserMedia.mockRejectedValue(new Error('NotAllowedError'));
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: origin });
    await settle();
    expect(voice.microphone).toBe('off');
    expect(FakeConnection.all[0]!.senders[0]!.replaced).toEqual([null]);
  });

  it('mutes the microphone track', async () => {
    const { voice } = await joined();
    voice.setMuted(true);
    expect([track.enabled, voice.microphone]).toEqual([false, 'muted']);
    voice.setMuted(false);
    expect(track.enabled).toBe(true);
  });

  it('routes a voice through the air filter, which follows the distance', async () => {
    const { bridge, source, filter, gain, panner } = await hearing(origin);
    expect([source.targets, filter.targets, gain.targets]).toEqual([[filter], [gain], [panner]]);
    expect([filter.type, filter.frequency.value]).toEqual(['lowpass', AIR_CUTOFF_NEAR_HZ]);
    bridge.peers({ b: { x: 21, y: 0, z: 0 } });
    expect(filter.frequency.value).toBeCloseTo(AIR_CUTOFF_FAR_HZ);
  });

  it('points the voice cone where the speaker faces, and is omnidirectional without yaw', async () => {
    const { bridge, panner } = await hearing({ ...origin, yawRad: Math.PI / 2 });
    expect(panner).toMatchObject(VOICE_CONE);
    expect(panner.orientationX.value).toBeCloseTo(-1);
    expect(panner.orientationZ.value).toBeCloseTo(0);
    bridge.peers({ b: origin });
    expect([panner.coneInnerAngle, panner.coneOuterAngle]).toEqual([360, 360]);
  });

  it('applies occlusion at once, keeps it across a reconnection and forgets it when the player leaves', async () => {
    const { bridge, voice, filter, gain } = await hearing(origin);
    voice.setPeerOcclusion('b', 1);
    expect(filter.frequency.value).toBeCloseTo(OCCLUDED_CUTOFF_HZ);
    expect(gain.gain.value).toBeCloseTo(OCCLUDED_GAIN);
    const rejoin = async () => {
      bridge.peers({ b: origin });
      await settle();
      FakeConnection.all.at(-1)!.ontrack!({ track, streams: [stream] });
      return FakeContext.last.gains.at(-1)!.gain.value;
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.advanceTimersByTime(RETRY_AFTER_MS);
    bridge.peers({ b: origin });
    expect(await rejoin()).toBeCloseTo(OCCLUDED_GAIN);
    bridge.peers({});
    expect(await rejoin()).toBe(1);
  });

  const values = (node: FakeNode) =>
    Object.fromEntries((['threshold', 'knee', 'ratio', 'attack', 'release'] as const).map((k) => [k, node[k].value]));

  it('sends the microphone through highpass, RNNoise and compressor, and releases them on dispose', async () => {
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: origin });
    await settle();
    const context = FakeContext.last;
    const [source, highpass, rnnoise, compressor, output] = [
      context.sources[0]!,
      context.filters[0]!,
      context.worklets[0]!,
      context.compressors[1]!,
      context.outputs[0]!,
    ];
    expect([highpass.type, highpass.frequency.value]).toEqual(['highpass', MIC_HIGHPASS_HZ]);
    expect(values(compressor)).toEqual(MIC_COMPRESSOR);
    expect([source.targets, highpass.targets, rnnoise.targets, compressor.targets]).toEqual([
      [highpass],
      [rnnoise],
      [compressor],
      [output],
    ]);
    expect([rnnoise.name, rnnoise.channelCount, rnnoise.options.processorOptions.maxChannels]).toEqual(['@sapphi-red/web-noise-suppressor/rnnoise', 1, 1]);
    expect(context.modules).toHaveLength(1);
    expect(FakeConnection.all[0]!.senders[0]!.replaced).toEqual(sent());
    expect(voice.microphoneProcessing).toBe('on');
    voice.setMuted(true);
    expect([track.enabled, sent()[0]!.enabled]).toEqual([false, false]);
    voice.dispose();
    expect([source, highpass, rnnoise, compressor, output].some((n) => n.connected)).toBe(false);
    expect(rnnoise.messages).toEqual(['destroy']);
  });

  it('goes around a suppressor whose processor crashed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { voice } = await joined();
    const context = FakeContext.last;
    context.worklets[0]!.onprocessorerror!();
    expect(context.filters[0]!.targets).toEqual([context.compressors[1]]);
    expect(voice.microphoneProcessing).toBe('unsuppressed');
    vi.restoreAllMocks();
  });

  const unsuppressed = async (voice: ProximityVoice) => {
    const context = FakeContext.last;
    expect(context.filters[0]!.targets).toEqual([context.compressors[1]]);
    expect(context.compressors[1]!.targets).toEqual([context.outputs[0]]);
    expect(context.worklets.some((n) => n.connected)).toBe(false);
    expect(voice.microphoneProcessing).toBe('unsuppressed');
  };

  it.each<[string, Partial<FakeContext>]>([
    ['there is no audioWorklet', { audioWorklet: undefined }],
    ['the worklet module fails to load', { audioWorklet: { addModule: async () => { throw new Error('blocked'); } } }],
    ['the context is not at 48 kHz', { sampleRate: 44_100 }],
  ])('keeps filtering and compressing when %s', async (_, broken) => {
    vi.stubGlobal('AudioContext', class extends FakeContext { constructor() { super(); Object.assign(this, broken); } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { voice } = await joined();
    await unsuppressed(voice);
    vi.restoreAllMocks();
  });

  it('keeps filtering and compressing when the WASM file is not WASM', async () => {
    vi.stubGlobal('fetch', async () => new Response('<!doctype html>', { status: 404 }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { voice } = await joined();
    await unsuppressed(voice);
    vi.restoreAllMocks();
  });

  it('gives up on a suppressor that never starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWorkletNode.starts = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const voice = new ProximityVoice(new FakeBridge('a'));
    const resuming = voice.resume();
    await vi.waitFor(() => expect(FakeContext.last.worklets).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SUPPRESSOR_TIMEOUT_MS);
    await resuming;
    await unsuppressed(voice);
    expect(FakeContext.last.worklets[0]!.messages).toEqual(['destroy']);
    vi.restoreAllMocks();
  });

  it('loads no suppressor when it is turned off', async () => {
    await new ProximityVoice(new FakeBridge('a'), { noiseSuppression: false }).resume();
    expect([FakeContext.last.modules, FakeContext.last.worklets]).toEqual([[], []]);
  });

  it('releases a chain whose worklet finished loading after dispose', async () => {
    let load!: () => void;
    vi.stubGlobal('AudioContext', class extends FakeContext {
      constructor() { super(); this.audioWorklet = { addModule: () => new Promise<void>((resolve) => (load = resolve)) }; }
    });
    const bridge = new FakeBridge('a');
    const voice = new ProximityVoice(bridge);
    const resuming = voice.resume();
    await vi.waitFor(() => expect(load).toBeDefined());
    voice.dispose();
    load();
    await resuming;
    expect(FakeContext.last.sources.some((n) => n.connected)).toBe(false);
    expect(FakeContext.last.worklets[0]!.messages).toEqual(['destroy']);
    expect(track.stop).toHaveBeenCalled();
    expect(bridge.update).toBeUndefined();
  });

  const at = (x: number): PlayerPose3D => ({ x, y: 0, z: 0 });

  it('pauses both directions for a far player and restores them, still muted', async () => {
    const { bridge, voice, source, panner } = await hearing(at(5));
    const connection = FakeConnection.all[0]!;
    const { replaced } = connection.senders[0]!;
    expect(replaced.splice(0)).toEqual(sent());
    voice.setMuted(true);

    bridge.peers({ b: at(21) });
    expect([replaced, voice.culledPeers]).toEqual([[], 0]);
    bridge.peers({ b: at(23) });
    bridge.peers({ b: at(19) });
    expect(replaced).toEqual([null]);
    expect([voice.isPeerCulled('b'), source.connected, panner.connected]).toEqual([true, false, false]);
    expect(connection.closed).toBe(false);

    bridge.peers({ b: at(17) });
    expect(replaced).toEqual([null, sent()[0]]);
    expect(sent()[0]!.enabled).toBe(false);
    expect([voice.culledPeers, source.connected, panner.connected]).toEqual([0, true, true]);
    expect(FakeConnection.all).toHaveLength(1);
  });

  it('sends nothing from the start to a player already out of range', async () => {
    const { bridge } = await joined('a');
    bridge.peers({ b: at(30) });
    await settle();
    expect(FakeConnection.all[0]!.senders[0]!.replaced).toEqual([null]);
  });

  it('retries a track switch that failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bridge } = await hearing(at(5));
    const sender = FakeConnection.all[0]!.senders[0]!;
    const working = sender.replaceTrack;
    sender.replaceTrack = async () => { throw new Error('busy'); };
    bridge.peers({ b: at(30) });
    await settle();
    sender.replaceTrack = working;
    bridge.peers({ b: at(30) });
    expect(sender.replaced).toEqual([sent()[0], null]);
    vi.restoreAllMocks();
  });

  it('mixes every peer through one limiter into the speakers', async () => {
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: origin, c: origin });
    await settle();
    for (const connection of FakeConnection.all) connection.ontrack!({ track, streams: [stream] });
    const context = FakeContext.last;
    const limiter = context.compressors[0]!;
    expect(values(limiter)).toEqual(MASTER_LIMITER);
    expect(limiter.targets).toEqual([context.destination]);
    expect(context.panners.map((p) => p.targets)).toEqual([[limiter], [limiter]]);
    voice.dispose();
    expect([limiter, ...context.panners].some((n) => n.connected)).toBe(false);
  });

  it('asks for Opus voice settings, and falls back if the description is refused', async () => {
    const offer = 'm=audio 9 RTP/AVP 111\r\na=rtpmap:111 opus/48000/2\r\n';
    const seen: string[] = [];
    vi.stubGlobal('RTCPeerConnection', class extends FakeConnection {
      override async setRemoteDescription(d: { type: string; sdp?: string }) {
        seen.push(d.sdp!);
        if (d.sdp !== offer) throw new Error('refused');
        await super.setRemoteDescription(d);
      }
    });
    const { bridge } = await joined('b');
    bridge.peers({ a: origin });
    bridge.signal!('a', { type: 'offer', connectionId: '1', sdp: offer });
    await settle();
    expect(seen).toEqual([preferOpusVoice(offer), offer]);
    expect(bridge.sent.map(([, s]) => s.type)).toEqual(['answer']);
  });

  it.each([
    ['processing fails', class extends FakeContext { createBiquadFilter(): FakeNode { throw new Error('unsupported'); } }],
    ['audio does not resume', class extends FakeContext { async resume() { throw new Error('blocked'); } }],
    ['there is no AudioContext', class { constructor() { throw new Error('unsupported'); } }],
  ])('sends the raw track when %s', async (_, Context) => {
    vi.stubGlobal('AudioContext', Context);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: origin });
    await settle();
    expect(FakeConnection.all[0]!.senders[0]!.replaced).toEqual([track]);
    expect(voice.microphoneProcessing).toBe('raw');
    voice.dispose();
    vi.restoreAllMocks();
  });

  it('closes everything on dispose', async () => {
    const { bridge, voice } = await joined('a');
    bridge.peers({ b: origin, c: origin });
    voice.dispose();
    voice.dispose();
    await settle();
    expect(FakeConnection.all.every((c) => c.closed)).toBe(true);
    expect(bridge.sent).toEqual([]);
    expect([bridge.signal, bridge.update]).toEqual([undefined, undefined]);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeContext.last.closed).toBe(true);
    await expect(voice.resume()).rejects.toThrow();
  });

  it('stops a microphone granted after dispose', async () => {
    let grant!: (value: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => { grant = resolve; }));
    const bridge = new FakeBridge('a');
    const voice = new ProximityVoice(bridge);
    const resuming = voice.resume();
    voice.dispose();
    grant(stream);
    await resuming;
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(bridge.update).toBeUndefined();
  });

  it('opens one microphone for two requests at once', async () => {
    const voice = new ProximityVoice(new FakeBridge('a'), { microphone: false });
    await voice.resume();
    await Promise.all([voice.setMicrophone(true), voice.setMicrophone(true)]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('releases a microphone still being processed as soon as it is disposed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWorkletNode.starts = false;
    const voice = new ProximityVoice(new FakeBridge('a'));
    const resuming = voice.resume();
    while (!FakeContext.last.worklets.length) await settle();
    voice.dispose();
    expect(track.stop).toHaveBeenCalled();
    // Aborting clears the 5 s readiness timeout immediately instead of waiting on timers.
    await resuming;
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
  });

  it('drops a peer whose remote offer creates no audio transceiver', async () => {
    vi.stubGlobal(
      'RTCPeerConnection',
      class extends FakeConnection {
        override async setRemoteDescription(d: { type: string }) {
          if (d.type === 'offer') this.addTransceiver('video', { direction: 'recvonly' });
          await super.setRemoteDescription(d);
        }
      },
    );
    const { bridge, voice } = await joined('b');
    bridge.peers({ a: origin });
    bridge.signal?.('a', { type: 'offer', connectionId: 'c1', sdp: 'v=0\r\n' });
    await settle();
    expect(voice.peerCount).toBe(0);
    expect(FakeConnection.all[0]!.closed).toBe(true);
    expect(bridge.sent).toEqual([]);
  });

  it('reuses the RNNoise WASM and worklet module across microphone toggles on the same context', async () => {
    const fetchSpy = vi.fn(async () => new Response(WASM));
    vi.stubGlobal('fetch', fetchSpy);
    const { voice } = await joined('a');
    await voice.setMicrophone(false);
    await voice.setMicrophone(true);
    expect(FakeContext.last.modules).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('preferOpusVoice', () => {
  it('adds or replaces the Opus parameters and leaves the rest alone', () => {
    const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=0\r\na=fmtp:63 111/111\r\n';
    expect(preferOpusVoice(sdp)).toBe(
      'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=64000\r\na=fmtp:63 111/111\r\n',
    );
    expect(preferOpusVoice('a=rtpmap:96 opus/48000/2\r\n')).toBe(
      'a=rtpmap:96 opus/48000/2\r\na=fmtp:96 useinbandfec=1;maxaveragebitrate=64000\r\n',
    );
    expect(preferOpusVoice('a=rtpmap:96 opus/48000/2')).toBe(
      'a=rtpmap:96 opus/48000/2\na=fmtp:96 useinbandfec=1;maxaveragebitrate=64000',
    );
    expect(preferOpusVoice('a=rtpmap:111 opus/48000/2\r\na=fmtp:111 foo=$&\r\n')).toBe(
      'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 foo=$&;useinbandfec=1;maxaveragebitrate=64000\r\n',
    );
    expect(preferOpusVoice('a=rtpmap:0 PCMU/8000\r\n')).toBe('a=rtpmap:0 PCMU/8000\r\n');
  });

  it('handles zero cutoff in applyOcclusion without producing NaN', () => {
    expect(applyOcclusion(0, 0.5)).toEqual({ cutoffHz: 0, gain: 0.7 });
  });
});
