import { createCompressor, createMicrophoneChain, VOICE_SAMPLE_RATE, type MicrophoneChain } from './microphoneChain.ts';
import { preferOpusVoice } from './opus.ts';
import {
  applyOcclusion,
  clampOcclusion,
  computeAirAbsorptionHz,
  distanceBetween,
  forwardFromYaw,
  isFinitePose,
  isOutOfRange,
  sanitizeConfig,
  VOICE_CONE,
} from './spatial.ts';
import type { MultiplayerVoiceBridge, PeersUpdate, PlayerPose3D, ProximityConfig, VoiceSignal } from './types.ts';

/** A connection that stays down this long is thrown away; the offering side then tries again. */
export const RETRY_AFTER_MS = 10_000;
const MAX_EARLY_CANDIDATES = 50;
/** Time constant of filter and gain changes, so that position steps do not click. */
const SMOOTHING_SECONDS = 0.1;
/** Keeps several voices, or one loud peak, from clipping the speakers. */
export const MASTER_LIMITER = { threshold: -6, knee: 6, ratio: 12, attack: 0.002, release: 0.1 };

export interface ProximityVoiceOptions {
  config?: Partial<ProximityConfig>;
  /** Without STUN/TURN servers only players on the same machine or network can connect. */
  iceServers?: RTCIceServer[];
  /** Asks for the microphone on the first `resume()`. On unless set to false; `setMicrophone` changes it later. */
  microphone?: boolean;
  /** RNNoise on the microphone. On unless set to false. */
  noiseSuppression?: boolean;
  /** Hysteresis around `maxDistance` for pausing the audio of far players. */
  cullMarginMeters?: number;
  /** Called whenever `microphone` or `connectedPeers` may have changed. */
  onChange?: () => void;
}

interface PeerSession {
  readonly connectionId: string;
  readonly connection: RTCPeerConnection;
  /** Remote candidates waiting for the remote description. */
  pending: RTCIceCandidateInit[];
  remoteReady: boolean;
  downSince: number | undefined;
  source?: MediaStreamAudioSourceNode;
  airFilter?: BiquadFilterNode;
  occlusionGain?: GainNode;
  panner?: PannerNode;
  audible: boolean;
  /** Too far away: no audio is sent to this player and theirs is not processed. */
  culled: boolean;
  sender?: RTCRtpSender;
  /** What `sender` was last asked to send; undefined after a failure, so that it is asked again. */
  sending?: MediaStreamTrack | null;
  lastCutoffHz?: number;
  lastGain?: number;
  sink?: HTMLAudioElement;
}

function createAudioContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
  } catch {
    return new AudioContext();
  }
}

export class ProximityVoice {
  private readonly config: ProximityConfig;
  private readonly peers = new Map<string, PeerSession>();
  /** Candidates that overtook their offer. */
  private readonly early = new Map<string, { connectionId: string; candidates: RTCIceCandidateInit[] }>();
  private unsubscribe: (() => void)[] = [];
  private positions: ReadonlyMap<string, PlayerPose3D> = new Map();
  private localPose?: PlayerPose3D;
  private readonly occlusion = new Map<string, number>();
  private chain?: MicrophoneChain;
  private masterLimiter?: DynamicsCompressorNode;
  private context?: AudioContext;
  private stream?: MediaStream;
  private opening?: MediaStream;
  private starting?: Promise<void>;
  /** The latest microphone request; turning it on or off waits for it. */
  private asking: Promise<void> = Promise.resolve();
  private muted = false;
  private disposed = false;
  private readonly lifecycle = new AbortController();
  private readonly bridge: MultiplayerVoiceBridge;
  private readonly options: ProximityVoiceOptions;

  constructor(bridge: MultiplayerVoiceBridge, options: ProximityVoiceOptions = {}) {
    this.bridge = bridge;
    this.options = options;
    this.config = sanitizeConfig(options.config);
  }

  /** `off` means listen only: the microphone was denied, is missing, or was not asked for yet. */
  get microphone(): 'on' | 'muted' | 'off' {
    if (!this.stream) return 'off';
    return this.muted ? 'muted' : 'on';
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get connectedPeers(): number {
    return [...this.peers.values()].filter((peer) => peer.connection.connectionState === 'connected').length;
  }

  /**
   * `unsuppressed`: filtered and compressed, but without noise suppression. `raw`: no processing at
   * all, the microphone is sent as captured.
   */
  get microphoneProcessing(): 'on' | 'unsuppressed' | 'raw' | 'off' {
    if (!this.stream) return 'off';
    if (!this.chain) return 'raw';
    return this.chain.suppressed ? 'on' : 'unsuppressed';
  }

  get culledPeers(): number {
    return [...this.peers.values()].filter((peer) => peer.culled).length;
  }

  isPeerCulled(peerId: string): boolean {
    return this.peers.get(peerId)?.culled ?? false;
  }

  /** Must be called from a user gesture. The first call also asks for the microphone and joins. */
  async resume(): Promise<void> {
    if (this.disposed) throw new Error('ProximityVoice was disposed');
    try {
      if (!this.context) {
        this.context = createAudioContext();
        this.masterLimiter = this.createMasterLimiter(this.context);
      }
    } catch (error) {
      // Others can still hear this player; nothing can be played here.
      console.warn('Voice AudioContext unavailable', error);
    }
    const resumed = Promise.resolve(this.context?.resume()).catch((error) => console.warn('Voice audio did not resume', error));
    this.starting ??= this.join(resumed);
    await Promise.all([resumed, this.starting]);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    for (const stream of [this.stream, this.chain?.stream]) {
      for (const track of stream?.getAudioTracks() ?? []) track.enabled = !muted;
    }
    this.options.onChange?.();
  }

  /** Turns the microphone on (from a user gesture) or off, releasing the device. Peers hear the change at once. */
  setMicrophone(on: boolean): Promise<void> {
    // One change at a time, so that two calls never open two microphones.
    const switched = this.asking.then(() => this.switchMicrophone(on));
    this.asking = switched.catch(() => {});
    return switched;
  }

  private async switchMicrophone(on: boolean): Promise<void> {
    if (this.disposed || on === (this.stream !== undefined)) return;
    if (on) {
      const resumed = Promise.resolve(this.context?.resume()).catch(() => {});
      await this.openMicrophone(resumed);
      return;
    }
    this.chain?.dispose();
    this.chain = undefined;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    for (const session of this.peers.values()) this.send(session);
    this.options.onChange?.();
  }

  /**
   * How blocked the path to a player is, from 0 (clear) to 1 (behind a wall). Meant for the game's
   * raycast. Kept across reconnections and forgotten when the player leaves.
   */
  setPeerOcclusion(peerId: string, amount01: number): void {
    if (this.disposed) return;
    this.occlusion.set(peerId, clampOcclusion(amount01));
    const session = this.peers.get(peerId);
    if (session?.audible) this.shape(peerId, session, false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifecycle.abort();
    for (const stop of this.unsubscribe) stop();
    this.unsubscribe = [];
    for (const peerId of [...this.peers.keys()]) this.drop(peerId);
    this.early.clear();
    this.occlusion.clear();
    this.chain?.dispose();
    this.chain = undefined;
    this.masterLimiter?.disconnect();
    this.masterLimiter = undefined;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    // A microphone still being processed is released now, not when its filters are ready.
    this.opening?.getTracks().forEach((track) => track.stop());
    void this.context?.close().catch(() => {});
    this.options.onChange?.();
  }

  private async join(resumed: Promise<void>): Promise<void> {
    // Listen from the start: the microphone joins the connections whenever it is granted.
    this.unsubscribe.push(
      this.bridge.onSignal((peerId, signal) => void this.receive(peerId, signal)),
      this.bridge.onPeersUpdate((update) => this.update(update)),
    );
    await (this.options.microphone === false ? resumed : (this.asking = this.openMicrophone(resumed)));
  }

  /** Without a microphone (denied or missing) the player only listens. */
  private async openMicrophone(resumed: Promise<void>): Promise<void> {
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: { ideal: VOICE_SAMPLE_RATE },
          sampleSize: { ideal: 16 },
        },
        video: false,
      });
    } catch {
      // Listen only.
    }
    await resumed;
    if (this.disposed) {
      stream?.getTracks().forEach((track) => track.stop());
      return;
    }
    this.opening = stream;
    const chain = stream && (await this.processMicrophone(stream));
    this.opening = undefined;
    if (this.disposed) {
      chain?.dispose();
      stream?.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    this.chain = chain;
    for (const session of this.peers.values()) this.send(session);
    this.setMuted(this.muted);
  }

  /** Undefined means the voices have to go straight to the speakers. */
  private createMasterLimiter(context: AudioContext): DynamicsCompressorNode | undefined {
    try {
      const limiter = createCompressor(context, MASTER_LIMITER);
      limiter.connect(context.destination);
      return limiter;
    } catch (error) {
      console.warn('Voice limiter unavailable', error);
      return undefined;
    }
  }

  /** Undefined means the raw track has to be sent. */
  private async processMicrophone(stream: MediaStream): Promise<MicrophoneChain | undefined> {
    // A context that is not running would turn the processed track into silence.
    if (this.context?.state !== 'running') return undefined;
    try {
      return await createMicrophoneChain(
        this.context,
        stream,
        this.options.noiseSuppression ?? true,
        this.lifecycle.signal,
      );
    } catch (error) {
      console.warn('Voice microphone processing failed', error);
      return undefined;
    }
  }

  private update({ local, peers }: PeersUpdate): void {
    if (this.disposed) return;
    for (const peerId of this.positions.keys()) if (!peers.has(peerId)) this.occlusion.delete(peerId);
    if (isFinitePose(local)) this.localPose = local;
    this.positions = peers;
    this.placeListener(local);
    const now = Date.now();
    for (const [peerId, session] of this.peers) {
      const expired = session.downSince !== undefined && now - session.downSince >= RETRY_AFTER_MS;
      if (peers.has(peerId)) {
        if (expired) {
          this.drop(peerId);
          continue;
        }
        if (this.updateRange(peerId, session)) this.options.onChange?.();
        this.send(session);
        this.place(peerId, session);
      } else {
        this.drop(peerId);
      }
    }
    for (const peerId of this.early.keys()) if (!peers.has(peerId)) this.early.delete(peerId);
    // Only the lower id offers, so two players never offer to each other at once.
    for (const peerId of peers.keys()) {
      if (!this.peers.has(peerId) && this.bridge.localPlayerId < peerId) void this.offer(peerId);
    }
  }

  private async offer(peerId: string): Promise<void> {
    const session = this.open(peerId, crypto.randomUUID());
    const { connection, connectionId } = session;
    try {
      this.addSender(session, connection.addTransceiver('audio', { direction: 'sendrecv' }));
      await connection.setLocalDescription(await connection.createOffer());
      if (this.peers.get(peerId) !== session) return;
      this.bridge.sendSignal(peerId, { type: 'offer', connectionId, sdp: connection.localDescription!.sdp });
    } catch (error) {
      // The session stays down and is replaced after RETRY_AFTER_MS.
      if (this.peers.get(peerId) === session) console.warn('Voice offer failed', error);
    }
  }

  private async receive(peerId: string, signal: VoiceSignal): Promise<void> {
    if (this.disposed || peerId === this.bridge.localPlayerId) return;
    const offering = this.bridge.localPlayerId < peerId;
    let session = this.peers.get(peerId);
    try {
      if (signal.type === 'offer') {
        if (offering || session?.connectionId === signal.connectionId) return;
        // Nothing, the microphone least of all, goes to a player who is not known to be in range.
        if (!this.localPose || !this.positions.has(peerId)) return;
        // A new attempt from the same player replaces the old one.
        this.drop(peerId);
        const early = this.early.get(peerId);
        this.early.delete(peerId);
        session = this.open(peerId, signal.connectionId);
        if (early?.connectionId === signal.connectionId) session.pending.push(...early.candidates);
        const { connection } = session;
        await this.describeRemote(connection, 'offer', signal.sdp);
        if (this.peers.get(peerId) !== session) return;
        const transceiver = connection.getTransceivers().find((t) => t.receiver.track?.kind === 'audio');
        if (!transceiver) {
          this.drop(peerId);
          return;
        }
        this.addSender(session, transceiver);
        await this.flushCandidates(session);
        await connection.setLocalDescription(await connection.createAnswer());
        if (this.peers.get(peerId) !== session) return;
        this.bridge.sendSignal(peerId, {
          type: 'answer',
          connectionId: signal.connectionId,
          sdp: connection.localDescription!.sdp,
        });
      } else if (session?.connectionId === signal.connectionId) {
        if (signal.type === 'answer') {
          if (!offering || session.connection.signalingState !== 'have-local-offer') return;
          await this.describeRemote(session.connection, 'answer', signal.sdp);
          if (this.peers.get(peerId) !== session) return;
          await this.flushCandidates(session);
        } else if (session.remoteReady) {
          await session.connection.addIceCandidate(signal.candidate);
        } else {
          session.pending.push(signal.candidate);
        }
      } else if (signal.type === 'ice-candidate' && !offering) {
        let early = this.early.get(peerId);
        if (early?.connectionId !== signal.connectionId) {
          early = { connectionId: signal.connectionId, candidates: [] };
          this.early.set(peerId, early);
        }
        if (early.candidates.length < MAX_EARLY_CANDIDATES) early.candidates.push(signal.candidate);
      }
    } catch (error) {
      if (session && this.peers.get(peerId) === session) console.warn(`Voice ${signal.type} failed`, error);
    }
  }

  private async describeRemote(connection: RTCPeerConnection, type: 'offer' | 'answer', sdp: string): Promise<void> {
    const tuned = preferOpusVoice(sdp);
    try {
      await connection.setRemoteDescription({ type, sdp: tuned });
    } catch (error) {
      if (tuned === sdp) throw error;
      // The call matters more than the voice quality settings.
      await connection.setRemoteDescription({ type, sdp });
    }
  }

  private async flushCandidates(session: PeerSession): Promise<void> {
    session.remoteReady = true;
    // One bad candidate must not discard the others.
    await Promise.all(
      session.pending.splice(0).map((candidate) =>
        session.connection.addIceCandidate(candidate).catch((error) => console.warn('Voice candidate failed', error)),
      ),
    );
  }

  private get outgoing(): MediaStream | undefined {
    return this.chain?.stream ?? this.stream;
  }

  /** Always sends and receives, so that the microphone can be switched later without renegotiating. */
  private addSender(session: PeerSession, transceiver: RTCRtpTransceiver): void {
    transceiver.direction = 'sendrecv';
    session.sender = transceiver.sender;
    this.send(session);
  }

  /** Stops sending to a far player without renegotiating, and resumes when they come back. */
  private send(session: PeerSession): void {
    const { sender } = session;
    if (!sender) return;
    // Muting disables the track itself, so putting it back keeps the player muted.
    const wanted = session.culled ? null : (this.outgoing?.getAudioTracks()[0] ?? null);
    if (session.sending === wanted) return;
    session.sending = wanted;
    sender.replaceTrack(wanted).catch((error) => {
      if (session.sending === wanted) session.sending = undefined;
      console.warn('Voice track switch failed', error);
    });
  }

  /** Returns whether the state changed. Keeps it while either position is unknown. */
  private updateRange(peerId: string, session: PeerSession): boolean {
    const pose = this.positions.get(peerId);
    if (!pose || !isFinitePose(pose) || !this.localPose) return false;
    const distance = distanceBetween(this.localPose, pose);
    const culled = isOutOfRange(session.culled, distance, this.config, this.options.cullMarginMeters);
    if (culled === session.culled) return false;
    session.culled = culled;
    return true;
  }

  private open(peerId: string, connectionId: string): PeerSession {
    const connection = new RTCPeerConnection({ iceServers: this.options.iceServers ?? [] });
    const session: PeerSession = {
      connectionId,
      connection,
      pending: [],
      remoteReady: false,
      downSince: Date.now(),
      audible: false,
      culled: false,
    };
    this.peers.set(peerId, session);
    this.updateRange(peerId, session);
    connection.onicecandidate = ({ candidate }) => {
      if (candidate) this.bridge.sendSignal(peerId, { type: 'ice-candidate', connectionId, candidate: candidate.toJSON() });
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === 'connected') session.downSince = undefined;
      else session.downSince ??= Date.now();
      this.options.onChange?.();
    };
    connection.ontrack = ({ track, streams }) => this.play(peerId, session, streams[0] ?? new MediaStream([track]));
    this.options.onChange?.();
    return session;
  }

  private play(peerId: string, session: PeerSession, stream: MediaStream): void {
    const context = this.context;
    if (!context) return;
    this.silence(session);
    // Chromium only decodes a remote WebRTC stream for Web Audio if a media element also holds it.
    const sink = document.createElement('audio');
    sink.muted = true;
    sink.hidden = true;
    sink.srcObject = stream;
    document.body.append(sink);
    void sink.play().catch(() => {});
    const panner = context.createPanner();
    // HRTF makes live WebRTC voices sound phasey and robotic in Chrome.
    panner.panningModel = 'equalpower';
    panner.distanceModel = 'linear';
    panner.refDistance = this.config.refDistance;
    panner.maxDistance = this.config.maxDistance;
    panner.rolloffFactor = this.config.rolloffFactor;
    panner.coneOuterGain = VOICE_CONE.coneOuterGain;
    const airFilter = context.createBiquadFilter();
    airFilter.type = 'lowpass';
    const occlusionGain = context.createGain();
    const source = context.createMediaStreamSource(stream);
    airFilter.connect(occlusionGain);
    occlusionGain.connect(panner);
    Object.assign(session, { sink, source, airFilter, occlusionGain, panner });
    this.place(peerId, session);
  }

  /** A voice is only processed and sent to the speakers while its position is known and in range. */
  private place(peerId: string, session: PeerSession): void {
    const { panner } = session;
    if (!panner) return;
    const pose = this.positions.get(peerId);
    if (!pose || !isFinitePose(pose) || session.culled) {
      if (session.audible) {
        session.source!.disconnect();
        panner.disconnect();
      }
      session.audible = false;
      return;
    }
    panner.positionX.value = pose.x;
    panner.positionY.value = pose.y;
    panner.positionZ.value = pose.z;
    this.orient(panner, pose);
    this.shape(peerId, session, !session.audible);
    if (!session.audible) {
      session.source!.connect(session.airFilter!);
      panner.connect(this.masterLimiter ?? this.context!.destination);
    }
    session.audible = true;
  }

  /** A speaker without a known orientation is heard the same from every side. */
  private orient(panner: PannerNode, { yawRad }: PlayerPose3D): void {
    const directed = yawRad !== undefined;
    panner.coneInnerAngle = directed ? VOICE_CONE.coneInnerAngle : 360;
    panner.coneOuterAngle = directed ? VOICE_CONE.coneOuterAngle : 360;
    if (!directed) return;
    const forward = forwardFromYaw(yawRad);
    panner.orientationX.value = forward.x;
    panner.orientationY.value = forward.y;
    panner.orientationZ.value = forward.z;
  }

  /** Air absorption and occlusion. `immediate` skips the smoothing for a voice that is not playing yet. */
  private shape(peerId: string, session: PeerSession, immediate: boolean): void {
    const { airFilter, occlusionGain } = session;
    const pose = this.positions.get(peerId);
    if (!airFilter || !occlusionGain || !pose) return;
    const distance = this.localPose ? distanceBetween(this.localPose, pose) : 0;
    const { cutoffHz, gain } = applyOcclusion(
      computeAirAbsorptionHz(distance, this.config),
      this.occlusion.get(peerId) ?? 0,
    );
    if (
      !immediate &&
      session.lastCutoffHz !== undefined &&
      session.lastGain !== undefined &&
      Math.abs(cutoffHz - session.lastCutoffHz) < 0.5 &&
      Math.abs(gain - session.lastGain) < 0.0005
    ) {
      return;
    }
    session.lastCutoffHz = cutoffHz;
    session.lastGain = gain;
    const now = this.context!.currentTime;
    for (const [param, value] of [[airFilter.frequency, cutoffHz], [occlusionGain.gain, gain]] as const) {
      if (immediate) {
        param.cancelScheduledValues(now);
        param.setValueAtTime(value, now);
      } else {
        param.setTargetAtTime(value, now, SMOOTHING_SECONDS);
      }
    }
  }

  private placeListener(pose: PlayerPose3D): void {
    if (!this.context || !isFinitePose(pose)) return;
    const { listener } = this.context;
    const forward = forwardFromYaw(pose.yawRad);
    // Firefox still lacks the AudioParam form of the listener.
    if (listener.positionX) {
      listener.positionX.value = pose.x;
      listener.positionY.value = pose.y;
      listener.positionZ.value = pose.z;
      listener.forwardX.value = forward.x;
      listener.forwardY.value = forward.y;
      listener.forwardZ.value = forward.z;
      listener.upX.value = 0;
      listener.upY.value = 1;
      listener.upZ.value = 0;
    } else {
      listener.setPosition(pose.x, pose.y, pose.z);
      listener.setOrientation(forward.x, forward.y, forward.z, 0, 1, 0);
    }
  }

  private silence(session: PeerSession): void {
    session.source?.disconnect();
    session.airFilter?.disconnect();
    session.occlusionGain?.disconnect();
    session.panner?.disconnect();
    if (session.sink) {
      session.sink.srcObject = null;
      session.sink.remove();
    }
    session.source = session.airFilter = session.occlusionGain = session.panner = session.sink = undefined;
    session.lastCutoffHz = session.lastGain = undefined;
    session.audible = false;
  }

  private drop(peerId: string): void {
    const session = this.peers.get(peerId);
    if (!session) return;
    this.peers.delete(peerId);
    const { connection } = session;
    connection.onicecandidate = connection.onconnectionstatechange = connection.ontrack = null;
    for (const receiver of connection.getReceivers()) receiver.track.stop();
    connection.close();
    this.silence(session);
    this.options.onChange?.();
  }
}
