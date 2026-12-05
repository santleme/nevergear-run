// A single-room relay: forwards runner states and WebRTC signalling. It stores nothing.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_PLAYERS, parseState, RELAY_PATH, type ServerMessage } from '../src/net/protocol.ts';
import type { VoiceSignal } from '../src/voice/types.ts';

/** Signalling messages carry session descriptions; nothing legitimate is bigger. */
const MAX_BYTES = 16 * 1024;
export const MAX_PER_SECOND = 120;
/** Unsent bytes a participant may pile up before being dropped: someone who stopped reading. */
export const MAX_BACKLOG = 256 * 1024;

export function deliver(
  socket: Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send' | 'terminate'>,
  message: ServerMessage,
): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_BACKLOG) socket.terminate();
  else socket.send(JSON.stringify(message));
}

interface UpgradeSource {
  on(event: 'upgrade', listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  once?(event: 'close', listener: () => void): unknown;
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

/** Rebuilds a `VoiceSignal` from the few fields WebRTC needs, so nothing else (or nested) is forwarded. */
export function cleanSignal(value: unknown): VoiceSignal | undefined {
  const { connectionId, type, sdp, candidate } = (value ?? {}) as Record<string, unknown>;
  if (!isText(connectionId, 64) || !connectionId) return undefined;
  if (type === 'offer' || type === 'answer') return isText(sdp, MAX_BYTES) ? { connectionId, type, sdp } : undefined;
  if (type !== 'ice-candidate' || typeof candidate !== 'object' || candidate === null) return undefined;
  const { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } = candidate as Record<string, unknown>;
  if (!isText(line, 2048)) return undefined;
  return {
    connectionId,
    type,
    candidate: {
      candidate: line,
      sdpMid: isText(sdpMid, 64) ? sdpMid : null,
      sdpMLineIndex:
        typeof sdpMLineIndex === 'number' && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex < 65536
          ? sdpMLineIndex
          : null,
      usernameFragment: isText(usernameFragment, 256) ? usernameFragment : null,
    },
  };
}

function isRelayPath(url = '/'): boolean {
  // The request target is whatever the sender typed: `//[` does not parse.
  return url.split('?')[0] === RELAY_PATH;
}

/** The dev and preview servers listen on localhost; any other name could point here by DNS rebinding. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Browsers always send Origin: refusing other sites keeps a stray web page out of the room. The Host
 * must also be local, or a site whose name was rebound to 127.0.0.1 would count as the same origin.
 */
export function sameOrigin(request: Pick<IncomingMessage, 'headers'>): boolean {
  const { origin, host } = request.headers;
  try {
    if (!host) return false;
    const parsedOrigin = origin ? new URL(origin) : undefined;
    const scheme = parsedOrigin?.protocol === 'https:' ? 'https' : 'http';
    const parsedHost = new URL(`${scheme}://${host}`);
    if (
      parsedHost.pathname !== '/' ||
      parsedHost.search ||
      parsedHost.hash ||
      parsedHost.username ||
      parsedHost.password ||
      !LOCAL_HOSTS.has(parsedHost.hostname)
    ) {
      return false;
    }
    return !parsedOrigin || parsedOrigin.host === parsedHost.host;
  } catch {
    return false;
  }
}

/** `soleUpgrader`: nothing else on this server answers upgrades, so other paths are closed, not left hanging. */
export function attachRelay(server: UpgradeSource, soleUpgrader = false): void {
  // No automatic pongs: browsers never ping, and replies would queue outside the backlog check.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, autoPong: false });
  const peers = new Map<number, WebSocket>();
  let nextId = 1;
  /** The one source of finish order for the room: the order in which finishes reach the relay. */
  const finishes = new Map<number, number>();
  let nextOrder = 1;
  const clearFinish = (id: number) => {
    if (finishes.delete(id) && finishes.size === 0) nextOrder = 1;
  };

  server.once?.('close', () => sockets.close());

  server.on('upgrade', (request, socket, head) => {
    // Node leaves an upgraded socket without an error listener: a reset would take the server down.
    socket.on('error', () => socket.destroy());
    // Other upgrade paths belong to someone else, such as Vite's hot reload.
    if (!isRelayPath(request.url)) return void (soleUpgrader && socket.destroy());
    if (!sameOrigin(request) || peers.size >= MAX_PLAYERS) return void socket.destroy();
    sockets.handleUpgrade(request, socket, head, (client) => {
      const id = nextId++;
      deliver(client, { t: 'welcome', id, peers: [...peers.keys()] });
      peers.forEach((other) => deliver(other, { t: 'join', id }));
      peers.set(id, client);
      finishes.forEach((order, finisher) => deliver(client, { t: 'finish', id: finisher, order, you: false }));
      let windowStart = 0;
      let count = 0;
      client.on('message', (data) => {
        const now = Date.now();
        if (now - windowStart >= 1000) [windowStart, count] = [now, 0];
        if (++count > MAX_PER_SECOND) return;
        let message: unknown;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        const state = parseState(message);
        if (state) {
          // A runner no longer saying it finished has started a new race.
          if (!state[5]) clearFinish(id);
          else if (!finishes.has(id)) {
            const order = nextOrder++;
            finishes.set(id, order);
            peers.forEach((other, otherId) => deliver(other, { t: 'finish', id, order, you: otherId === id }));
          }
          peers.forEach((other, otherId) => otherId !== id && deliver(other, { t: 'state', id, d: state }));
          return;
        }
        const { to, signal } = (message ?? {}) as { to?: unknown; signal?: unknown };
        const target = typeof to === 'number' && to !== id ? peers.get(to) : undefined;
        const clean = cleanSignal(signal);
        if (target && clean) deliver(target, { t: 'signal', from: id, signal: clean });
      });
      client.on('error', () => client.terminate());
      client.on('close', () => {
        peers.delete(id);
        clearFinish(id);
        peers.forEach((other) => deliver(other, { t: 'leave', id }));
      });
    });
  });
}
