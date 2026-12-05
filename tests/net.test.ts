import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { attachRelay, cleanSignal, deliver, MAX_BACKLOG, MAX_PER_SECOND, sameOrigin } from '../server/relay.ts';
import { CHARACTERS } from '../src/game/characters.ts';
import { NetClient } from '../src/net/client.ts';
import { encodeState, MAX_PLAYERS, packAppearance, parseState, RELAY_PATH, unpackAppearance } from '../src/net/protocol.ts';

describe('wire format', () => {
  it('round-trips every appearance and survives an unknown one', () => {
    for (const { id: character } of CHARACTERS) expect(unpackAppearance(packAppearance({ character }))).toEqual({ character });
    expect(unpackAppearance(511)).toEqual({ character: 'male-a' });
  });

  it('stays under 80 bytes and rejects nonsense', () => {
    const text = encodeState({ s: 987654.321, laneOffset: -2.123456, speed: 11.98765, dance: true, avatar: 511, finished: true });
    expect(text.length).toBeLessThan(80);
    expect(parseState(JSON.parse(text))).toBeDefined();
    for (const bad of [null, {}, [1, 2, 3], [-1, 0, 0, 0, 0, 0], [0, 9, 0, 0, 0, 0], [0, 0, 99, 0, 0, 0], [0, 0, 0, 0, 1.5, 0], [0, 0, '1', 0, 0, 0], [0, 0, 0, 0, 0, 2]])
      expect(parseState(bad)).toBeUndefined();
  });
});

describe('voice signals through the relay', () => {
  it('rebuilds offers, answers and candidates with only their own fields', () => {
    expect(cleanSignal({ connectionId: 'c', type: 'answer', sdp: 's', extra: { deep: 1 } })).toEqual({
      connectionId: 'c',
      type: 'answer',
      sdp: 's',
    });
    expect(
      cleanSignal({ connectionId: 'c', type: 'ice-candidate', sdp: 's', candidate: { candidate: 'x', sdpMLineIndex: 0, extra: 1 } }),
    ).toEqual({
      connectionId: 'c',
      type: 'ice-candidate',
      candidate: { candidate: 'x', sdpMid: null, sdpMLineIndex: 0, usernameFragment: null },
    });
    expect(
      cleanSignal({ connectionId: 'c', type: 'ice-candidate', candidate: { candidate: '', sdpMid: 7, sdpMLineIndex: -1, usernameFragment: 'u' } }),
    ).toEqual({
      connectionId: 'c',
      type: 'ice-candidate',
      candidate: { candidate: '', sdpMid: null, sdpMLineIndex: null, usernameFragment: 'u' },
    });
  });

  it('drops anything that is not a VoiceSignal or is too big', () => {
    const long = (n: number) => 'x'.repeat(n);
    for (const bad of [
      null,
      'offer',
      [],
      { type: 'offer', sdp: 's' },
      { connectionId: '', type: 'offer', sdp: 's' },
      { connectionId: 1, type: 'offer', sdp: 's' },
      { connectionId: long(65), type: 'offer', sdp: 's' },
      { connectionId: 'c', type: 'bye', sdp: 's' },
      { connectionId: 'c', type: 'offer' },
      { connectionId: 'c', type: 'offer', sdp: { s: 1 } },
      { connectionId: 'c', type: 'answer', sdp: long(16 * 1024 + 1) },
      { connectionId: 'c', type: 'ice-candidate' },
      { connectionId: 'c', type: 'ice-candidate', candidate: 'x' },
      { connectionId: 'c', type: 'ice-candidate', candidate: { candidate: long(2049) } },
      { connectionId: 'c', description: { type: 'offer', sdp: 's' } },
    ])
      expect(cleanSignal(bad)).toBeUndefined();
  });
});

describe('relay', () => {
  const server = createServer();
  attachRelay(server);
  let url = '';
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${RELAY_PATH}`;
  });
  afterAll(() => void server.close());

  const connect = (origin?: string, to = url) => {
    const socket = new WebSocket(to, origin ? { origin } : {});
    const inbox: unknown[] = [];
    socket.on('message', (data) => inbox.push(JSON.parse(String(data))));
    const next = async () => {
      for (let i = 0; i < 200 && !inbox.length; i += 1) await new Promise((r) => setTimeout(r, 10));
      return inbox.shift() as Record<string, unknown>;
    };
    return { socket, next };
  };

  it('introduces peers, forwards states and signals, and announces departures', async () => {
    const a = connect();
    const first = await a.next();
    const b = connect();
    const second = await b.next();
    expect(second).toMatchObject({ t: 'welcome', peers: [first.id] });
    expect(await a.next()).toEqual({ t: 'join', id: second.id });
    b.socket.send('[10,0,3,0,5,0]');
    expect(await a.next()).toEqual({ t: 'state', id: second.id, d: [10, 0, 3, 0, 5, 0] });
    b.socket.send('not json');
    const deep = `{"to":${first.id},"signal":{"a":${'['.repeat(5000)}${']'.repeat(5000)}}}`;
    b.socket.send(deep);
    b.socket.send(JSON.stringify({ to: first.id, signal: { connectionId: 'c', type: 'offer' } }));
    b.socket.send(JSON.stringify({ to: first.id, signal: { connectionId: 'c', type: 'offer', sdp: 'v=0', extra: 1 } }));
    expect(await a.next()).toEqual({ t: 'signal', from: second.id, signal: { connectionId: 'c', type: 'offer', sdp: 'v=0' } });
    b.socket.close();
    expect(await a.next()).toEqual({ t: 'leave', id: second.id });
    a.socket.close();
  });

  it('survives a request target that is not a URL', () => {
    expect(() => server.emit('upgrade', { url: '//[', headers: {} }, new PassThrough(), Buffer.alloc(0))).not.toThrow();
  });

  it('survives a reset on an upgrade it leaves to others', () => {
    const socket = new PassThrough();
    server.emit('upgrade', { url: '/nope', headers: {} }, socket, Buffer.alloc(0));
    expect(() => socket.emit('error', new Error('read ECONNRESET'))).not.toThrow();
  });

  it('closes upgrades nobody else will answer only when it is the sole listener', () => {
    for (const only of [false, true]) {
      const alone = createServer();
      attachRelay(alone, only);
      const socket = new PassThrough();
      alone.emit('upgrade', { url: '/nope', headers: {} }, socket, Buffer.alloc(0));
      expect(socket.destroyed).toBe(only);
    }
  });

  it('drops a participant who stopped reading instead of queueing for them', () => {
    const calls: string[] = [];
    const socket = (bufferedAmount: number) => ({
      readyState: WebSocket.OPEN,
      bufferedAmount,
      send: () => void calls.push('send'),
      terminate: () => void calls.push('terminate'),
    });
    deliver(socket(0), { t: 'leave', id: 1 });
    deliver(socket(MAX_BACKLOG + 1), { t: 'leave', id: 1 });
    expect(calls).toEqual(['send', 'terminate']);
  });

  it('refuses a page from another site', async () => {
    const { socket } = connect('http://elsewhere.example');
    await new Promise((resolve) => socket.on('error', resolve));
  });

  it('refuses a Host that is not local, even with a matching Origin (DNS rebinding)', async () => {
    const headers = (host?: string, origin?: string) => ({ headers: { host, origin } });
    for (const host of ['localhost:5173', '127.0.0.1:5173', '[::1]:5173', 'localhost'])
      expect(sameOrigin(headers(host, `http://${host}`))).toBe(true);
    expect(sameOrigin(headers('localhost:5173'))).toBe(true);
    for (const host of ['evil.example:5173', '192.168.0.2:5173', 'localhost.evil.example', 'localhost@evil.example', undefined])
      expect(sameOrigin(headers(host, `http://${host}`))).toBe(false);
    expect(sameOrigin(headers('localhost:5173', 'http://localhost:5174'))).toBe(false);
    const { socket } = connect(undefined, url.replace('127.0.0.1', 'localhost'));
    await new Promise((resolve) => socket.on('open', resolve));
    socket.close();
    const rebound = new WebSocket(url, { headers: { host: 'evil.example' }, origin: 'http://evil.example' });
    await new Promise((resolve) => rebound.on('error', resolve));
  });

  it('gives the whole room one finish order, newcomers included', async () => {
    const room = createServer();
    attachRelay(room);
    await new Promise<void>((resolve) => room.listen(0, '127.0.0.1', resolve));
    const at = `ws://127.0.0.1:${(room.address() as AddressInfo).port}${RELAY_PATH}`;
    const a = connect(undefined, at);
    const first = await a.next();
    const b = connect(undefined, at);
    const second = await b.next();
    await a.next();
    // Just short of the line: the wire rounds it up to 1300, which must not count.
    const near = { s: 1299.998, laneOffset: 0, speed: 3, dance: false, avatar: 5 };
    b.socket.send(encodeState({ ...near, finished: false }));
    expect(await a.next()).toEqual({ t: 'state', id: second.id, d: [1300, 0, 3, 0, 5, 0] });
    b.socket.send(encodeState({ ...near, s: 1300.001, finished: true }));
    expect(await b.next()).toEqual({ t: 'finish', id: second.id, order: 1, you: true });
    expect(await a.next()).toEqual({ t: 'finish', id: second.id, order: 1, you: false });
    expect(await a.next()).toMatchObject({ t: 'state' });
    a.socket.send('[1300.5,0,3,0,5,1]');
    expect(await a.next()).toEqual({ t: 'finish', id: first.id, order: 2, you: true });
    const c = connect(undefined, at);
    await c.next();
    expect(await c.next()).toMatchObject({ t: 'finish', id: second.id, order: 1 });
    expect(await c.next()).toMatchObject({ t: 'finish', id: first.id, order: 2 });
    for (const peer of [a, b, c]) peer.socket.close();
    room.close();
  });

  it('normalizes local Host headers and rejects userinfo or paths in sameOrigin', () => {
    expect(sameOrigin({ headers: { host: 'LOCALHOST:5173', origin: 'http://localhost:5173' } })).toBe(true);
    expect(sameOrigin({ headers: { host: 'localhost:80', origin: 'http://localhost' } })).toBe(true);
    expect(sameOrigin({ headers: { host: 'localhost:443', origin: 'https://localhost' } })).toBe(true);
    expect(sameOrigin({ headers: { host: 'localhost/evil', origin: 'http://localhost' } })).toBe(false);
    expect(sameOrigin({ headers: { host: 'user@localhost:5173', origin: 'http://localhost:5173' } })).toBe(false);
  });

  it('ignores self-signals and resets finish numbering once everyone restarts or leaves', async () => {
    const room = createServer();
    attachRelay(room);
    await new Promise<void>((resolve) => room.listen(0, '127.0.0.1', resolve));
    const at = `ws://127.0.0.1:${(room.address() as AddressInfo).port}${RELAY_PATH}`;

    const a = connect(undefined, at);
    const first = await a.next();
    const b = connect(undefined, at);
    const second = await b.next();
    await a.next();

    // Self-signal is dropped; a subsequent valid state arrives first.
    a.socket.send(JSON.stringify({ to: first.id, signal: { connectionId: 'self', type: 'offer', sdp: 'v=0' } }));
    b.socket.send('[1300,0,3,0,1,1]');
    expect(await b.next()).toEqual({ t: 'finish', id: second.id, order: 1, you: true });
    expect(await a.next()).toEqual({ t: 'finish', id: second.id, order: 1, you: false });
    expect(await a.next()).toMatchObject({ t: 'state', id: second.id });

    // Once the only finisher restarts (`finished = 0`), the next race starts back at 1st place.
    b.socket.send('[0,0,0,0,1,0]');
    expect(await a.next()).toMatchObject({ t: 'state', id: second.id });
    a.socket.send('[1300,0,3,0,1,1]');
    expect(await a.next()).toEqual({ t: 'finish', id: first.id, order: 1, you: true });
    expect(await b.next()).toEqual({ t: 'finish', id: first.id, order: 1, you: false });

    // Disconnecting the remaining finisher also resets finish order to 1.
    a.socket.close();
    await b.next(); // state from a
    await b.next(); // leave for a
    b.socket.send('[1301,0,3,0,1,1]');
    expect(await b.next()).toEqual({ t: 'finish', id: second.id, order: 1, you: true });

    b.socket.close();
    room.close();
  });

  it('rejects connections beyond MAX_PLAYERS and drops messages over MAX_PER_SECOND', async () => {
    const room = createServer();
    attachRelay(room);
    await new Promise<void>((resolve) => room.listen(0, '127.0.0.1', resolve));
    const at = `ws://127.0.0.1:${(room.address() as AddressInfo).port}${RELAY_PATH}`;

    const peers = Array.from({ length: MAX_PLAYERS }, () => connect(undefined, at));
    await Promise.all(peers.map((peer) => peer.next()));

    const extra = new WebSocket(at);
    const rejected = await new Promise<boolean>((resolve) => {
      extra.once('open', () => resolve(false));
      extra.once('error', () => resolve(true));
      extra.once('close', () => resolve(true));
    });
    expect(rejected).toBe(true);

    // Flood from peer 0 and count forwarded state messages observed by peer 1.
    const received: number[] = [];
    peers[1]!.socket.on('message', (raw) => {
      const parsed = JSON.parse(String(raw)) as { t?: string; d?: number[] };
      if (parsed.t === 'state' && parsed.d) received.push(parsed.d[0]!);
    });
    for (let i = 0; i < MAX_PER_SECOND + 25; i += 1) {
      peers[0]!.socket.send(`[${i},0,1,0,0,0]`);
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(received.length).toBeLessThanOrEqual(MAX_PER_SECOND);

    peers.forEach((peer) => peer.socket.close());
    room.close();
  });
});

describe('NetClient', () => {
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    static last?: FakeSocket;
    readyState = FakeSocket.OPEN;
    sent: string[] = [];
    closed = false;
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      FakeSocket.last = this;
    }
    send(payload: string) {
      this.sent.push(payload);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
    emitMessage(data: string) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores malformed payloads, populates peers before welcome, and cleans up on close', () => {
    vi.stubGlobal('location', { protocol: 'https:', host: 'localhost:5173' });
    vi.stubGlobal('WebSocket', FakeSocket);
    const log: unknown[] = [];
    const client = new NetClient({
      welcome: (id) => log.push(['welcome', id, client.peerCount]),
      join: (id) => log.push(['join', id]),
      leave: (id) => log.push(['leave', id]),
      state: (id, state) => log.push(['state', id, state.s]),
      signal: (from, signal) => log.push(['signal', from, signal]),
      finish: (id, order) => log.push(['finish', id, order]),
      closed: () => log.push(['closed']),
    });
    const socket = FakeSocket.last!;
    expect(socket.url).toBe(`wss://localhost:5173${RELAY_PATH}`);

    // Garbage, non-objects, unknown message types, and malformed finishes do not throw or leak.
    for (const bad of ['{broken', 'null', '42', '{"t":"unknown","id":2,"d":[1,0,1,0,0,0]}', '{"t":"finish","order":1}']) {
      socket.emitMessage(bad);
    }
    expect(log).toEqual([]);

    socket.emitMessage(JSON.stringify({ t: 'welcome', id: 7, peers: [2, 3] }));
    socket.emitMessage(JSON.stringify({ t: 'state', id: 2, d: [42, 0, 3, 0, 0, 0] }));
    socket.emitMessage(JSON.stringify({ t: 'finish', id: 7, order: 1, you: true }));
    socket.emitMessage(JSON.stringify({ t: 'finish', id: 2, order: 2, you: false }));
    socket.close();

    expect(client.id).toBe(7);
    expect(client.peerCount).toBe(0);
    expect(log).toEqual([
      ['join', 2],
      ['join', 3],
      ['welcome', 7, 2],
      ['state', 2, 42],
      ['finish', undefined, 1],
      ['finish', 2, 2],
      ['leave', 2],
      ['leave', 3],
      ['closed'],
    ]);
  });
});
