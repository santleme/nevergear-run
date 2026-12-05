import { decodeState, encodeState, parseState, RELAY_PATH, type RunnerState, type ServerMessage } from './protocol.ts';

export interface NetEvents {
  welcome?(id: number): void;
  join(id: number): void;
  leave(id: number): void;
  state(id: number, state: RunnerState): void;
  signal(from: number, signal: unknown): void;
  /** `id` is undefined for this player's own finish. */
  finish(id: number | undefined, order: number): void;
  closed(): void;
}

export class NetClient {
  private readonly socket: WebSocket;
  private readonly peers = new Set<number>();
  /** This player's number in the room, from the relay's welcome. */
  id: number | undefined;

  constructor(events: NetEvents) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.socket = new WebSocket(`${protocol}//${location.host}${RELAY_PATH}`);
    const join = (id: number) => {
      if (typeof id !== 'number' || !Number.isFinite(id)) return;
      this.peers.add(id);
      events.join(id);
    };
    this.socket.addEventListener('message', (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!raw || typeof raw !== 'object') return;
      const message = raw as Partial<ServerMessage>;
      if (message.t === 'welcome') {
        if (typeof message.id !== 'number' || !Array.isArray(message.peers)) return;
        this.id = message.id;
        message.peers.forEach(join);
        events.welcome?.(message.id);
      } else if (message.t === 'join') {
        if (typeof message.id === 'number') join(message.id);
      } else if (message.t === 'leave') {
        if (typeof message.id !== 'number') return;
        this.peers.delete(message.id);
        events.leave(message.id);
      } else if (message.t === 'signal') {
        if (typeof message.from === 'number') events.signal(message.from, message.signal);
      } else if (message.t === 'finish') {
        if (typeof message.order !== 'number') return;
        if (message.you) events.finish(undefined, message.order);
        else if (typeof message.id === 'number') events.finish(message.id, message.order);
      } else if (message.t === 'state') {
        if (typeof message.id !== 'number') return;
        const state = parseState(message.d);
        if (state) events.state(message.id, decodeState(state));
      }
    });
    this.socket.addEventListener('close', () => {
      this.peers.forEach((id) => events.leave(id));
      this.peers.clear();
      events.closed();
    });
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get peerIds(): Iterable<number> {
    return this.peers;
  }

  sendState(state: RunnerState): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(encodeState(state));
  }

  sendSignal(to: number, signal: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ to, signal }));
  }

  close(): void {
    this.socket.close();
  }
}
