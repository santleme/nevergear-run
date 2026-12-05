import { describe, expect, it } from 'vitest';
import { computeStandings } from '../src/game/standings.ts';

describe('computeStandings', () => {
  it('returns local rival standings when running solo', () => {
    expect(
      computeStandings({
        localPlace: 2,
        localCount: 3,
        playerDistance: 420,
        finished: false,
        myFinishOrder: undefined,
        remotes: new Map(),
        finishOrders: new Map(),
      }),
    ).toEqual({ place: 2, runners: 3 });
  });

  it('counts unseen relay finishers as both runners and ahead while still racing', () => {
    expect(
      computeStandings({
        localPlace: 1,
        localCount: 3,
        playerDistance: 50,
        finished: false,
        myFinishOrder: undefined,
        remotes: new Map([[4, 30]]),
        finishOrders: new Map([
          [2, 1],
          [3, 2],
        ]),
      }),
    ).toEqual({ place: 3, runners: 6 });
  });

  it('keeps a known finisher ahead even if their quantized state lags slightly', () => {
    expect(
      computeStandings({
        localPlace: 1,
        localCount: 3,
        playerDistance: 1299.95,
        finished: false,
        myFinishOrder: undefined,
        remotes: new Map([
          [2, 1299.9],
          [3, 900],
        ]),
        finishOrders: new Map([[2, 1]]),
      }),
    ).toEqual({ place: 2, runners: 5 });
  });

  it('ranks finished players strictly by relay order and places already-known finishers ahead before confirmation', () => {
    const finishOrders = new Map([
      [2, 1],
      [3, 3],
    ]);
    const remotes = new Map([
      [2, 1300],
      [3, 1300],
      [4, 800],
    ]);
    expect(
      computeStandings({
        localPlace: 1,
        localCount: 3,
        playerDistance: 1300.2,
        finished: true,
        myFinishOrder: undefined,
        remotes,
        finishOrders,
      }),
    ).toEqual({ place: 3, runners: 6 });

    expect(
      computeStandings({
        localPlace: 1,
        localCount: 3,
        playerDistance: 1300.2,
        finished: true,
        myFinishOrder: 2,
        remotes,
        finishOrders,
      }),
    ).toEqual({ place: 2, runners: 6 });
  });
});
