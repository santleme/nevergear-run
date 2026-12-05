import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { attachRelay, deliver, MAX_BACKLOG, sameOrigin } from '../server/relay.ts';
import { HAIR_OPTIONS, type Appearance } from '../src/game/avatar.ts';
import { encodeState, packAppearance, parseState, RELAY_PATH, unpackAppearance } from '../src/net/protocol.ts';

describe('wire format', () => {
  it('round-trips every appearance', () => {
    for (const body of ['male', 'female'] as const)
      for (const { id: hair } of HAIR_OPTIONS)
        for (const hairColor of ['natural', 'violet'] as const) {
          const appearance: Appearance = { body, skin: 'light', hair, hairColor, beard: true, glasses: false };
          expect(unpackAppearance(packAppearance(appearance))).toEqual(appearance);
        }
  });

  it('stays under 80 bytes and rejects nonsense', () => {
    const text = encodeState({ s: 987654.321, laneOffset: -2.123456, speed: 11.98765, dance: true, avatar: 511, finished: true });
    expect(text.length).toBeLessThan(80);
    expect(parseState(JSON.parse(text))).toBeDefined();
    for (const bad of [null, {}, [1, 2, 3], [-1, 0, 0, 0, 0, 0], [0, 9, 0, 0, 0, 0], [0, 0, 99, 0, 0, 0], [0, 0, 0, 0, 1.5, 0], [0, 0, '1', 0, 0, 0], [0, 0, 0, 0, 0, 2]])
      expect(parseState(bad)).toBeUndefined();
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
    b.socket.send(JSON.stringify({ to: first.id, signal: { candidate: { candidate: 'x', extra: 1 } } }));
    expect(await a.next()).toEqual({
      t: 'signal',
      from: second.id,
      signal: { candidate: { candidate: 'x', sdpMid: null, sdpMLineIndex: null, usernameFragment: null } },
    });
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
});
