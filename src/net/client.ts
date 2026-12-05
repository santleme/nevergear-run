import { decodeState, encodeState, parseState, RELAY_PATH, type RunnerState, type ServerMessage } from './protocol.ts';

export interface NetEvents {
  /** `initiator`: this side was the newcomer, so it makes the voice offer. */
  join(id: number, initiator: boolean): void;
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

  constructor(events: NetEvents) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.socket = new WebSocket(`${protocol}//${location.host}${RELAY_PATH}`);
    const join = (id: number, initiator: boolean) => {
      this.peers.add(id);
      events.join(id, initiator);
    };
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      if (message.t === 'welcome') message.peers.forEach((id) => join(id, true));
      else if (message.t === 'join') join(message.id, false);
      else if (message.t === 'leave') {
        this.peers.delete(message.id);
        events.leave(message.id);
      } else if (message.t === 'signal') events.signal(message.from, message.signal);
      else if (message.t === 'finish') events.finish(message.you ? undefined : message.id, message.order);
      else {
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
