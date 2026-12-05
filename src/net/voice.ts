// Proximity voice: WebRTC peer to peer, each remote voice placed where its runner is.
import { Vector3, type Camera } from 'three';

const MAX_DISTANCE = 35;

type Signal = { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit };

interface Peer {
  connection: RTCPeerConnection;
  panner: PannerNode;
  /** The inverse model never reaches silence: this cuts voices past MAX_DISTANCE. */
  gate: GainNode;
  /** Signals are applied one at a time, in the order they arrive. */
  queue: Promise<unknown>;
  source?: MediaStreamAudioSourceNode;
  sink?: HTMLAudioElement;
}

export class VoiceChat {
  private readonly context = new AudioContext();
  private readonly peers = new Map<number, Peer>();
  private microphone?: MediaStream;
  private asking = false;
  private closed = false;
  private readonly forward = new Vector3();

  constructor(private readonly send: (to: number, signal: Signal) => void) {}

  get speaking(): boolean {
    return this.microphone !== undefined;
  }

  add(id: number, initiator: boolean): void {
    const peer = this.create(id);
    if (!initiator) return;
    peer.connection.addTransceiver(this.microphone?.getAudioTracks()[0] ?? 'audio', { direction: 'sendrecv' });
    this.enqueue(peer, async () => {
      await peer.connection.setLocalDescription();
      this.send(id, { description: peer.connection.localDescription!.toJSON() });
    });
  }

  signal(from: number, raw: unknown): void {
    const peer = this.peers.get(from) ?? this.create(from);
    const { description, candidate } = raw as Signal;
    this.enqueue(peer, async () => {
      if (description) {
        await peer.connection.setRemoteDescription(description);
        if (description.type !== 'offer') return;
        for (const transceiver of peer.connection.getTransceivers()) {
          transceiver.direction = 'sendrecv';
          await transceiver.sender.replaceTrack(this.microphone?.getAudioTracks()[0] ?? null);
        }
        await peer.connection.setLocalDescription();
        this.send(from, { description: peer.connection.localDescription!.toJSON() });
      } else if (candidate) await peer.connection.addIceCandidate(candidate);
    });
  }

  async setMicrophone(on: boolean): Promise<void> {
    if (on === this.speaking || this.asking || this.closed) return;
    if (on) {
      this.asking = true;
      try {
        await this.context.resume();
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        // The player may have left the room while the permission prompt was open.
        if (this.closed) return stream.getTracks().forEach((track) => track.stop());
        this.microphone = stream;
      } finally {
        this.asking = false;
      }
    } else {
      this.microphone?.getTracks().forEach((track) => track.stop());
      this.microphone = undefined;
    }
    const track = this.microphone?.getAudioTracks()[0] ?? null;
    for (const { connection } of this.peers.values())
      for (const transceiver of connection.getTransceivers()) await transceiver.sender.replaceTrack(track);
  }

  /** Moves the ears with the camera and each voice with its runner. */
  update(camera: Camera, positionOf: (id: number) => Vector3 | undefined): void {
    const listener = this.context.listener;
    const { x, y, z } = camera.position;
    const f = camera.getWorldDirection(this.forward);
    if (listener.positionX) {
      listener.positionX.value = x;
      listener.positionY.value = y;
      listener.positionZ.value = z;
      listener.forwardX.value = f.x;
      listener.forwardY.value = f.y;
      listener.forwardZ.value = f.z;
      listener.upY.value = 1;
    } else {
      // Firefox only has the older setters.
      listener.setPosition(x, y, z);
      listener.setOrientation(f.x, f.y, f.z, 0, 1, 0);
    }
    for (const [id, { panner, gate }] of this.peers) {
      const at = positionOf(id);
      if (!at) continue;
      panner.positionX.value = at.x;
      panner.positionY.value = at.y + 1.6;
      panner.positionZ.value = at.z;
      gate.gain.setTargetAtTime(at.distanceTo(camera.position) > MAX_DISTANCE ? 0 : 1, this.context.currentTime, 0.2);
    }
  }

  remove(id: number): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.connection.close();
    peer.source?.disconnect();
    peer.panner.disconnect();
    peer.gate.disconnect();
    if (peer.sink) peer.sink.srcObject = null;
    this.peers.delete(id);
  }

  close(): void {
    this.closed = true;
    [...this.peers.keys()].forEach((id) => this.remove(id));
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = undefined;
    void this.context.close();
  }

  private create(id: number): Peer {
    // No STUN or TURN server: voice connects on the same network without contacting anyone else.
    const connection = new RTCPeerConnection({ iceServers: [] });
    const panner = new PannerNode(this.context, {
      panningModel: 'HRTF',
      distanceModel: 'inverse',
      refDistance: 4,
      maxDistance: MAX_DISTANCE,
    });
    const gate = this.context.createGain();
    // Silent until the runner has a position.
    gate.gain.value = 0;
    panner.connect(gate).connect(this.context.destination);
    const peer: Peer = { connection, panner, gate, queue: Promise.resolve() };
    connection.addEventListener('icecandidate', (event) => {
      if (event.candidate) this.send(id, { candidate: event.candidate.toJSON() });
    });
    connection.addEventListener('track', (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      // Chrome only feeds a remote stream into Web Audio once a media element is also playing it.
      peer.sink = new Audio();
      peer.sink.muted = true;
      peer.sink.srcObject = stream;
      void peer.sink.play().catch(() => undefined);
      peer.source = this.context.createMediaStreamSource(stream);
      peer.source.connect(panner);
    });
    this.peers.set(id, peer);
    return peer;
  }

  private enqueue(peer: Peer, task: () => Promise<void>): void {
    peer.queue = peer.queue.then(task).catch((error) => console.warn('Voz:', error));
  }
}
