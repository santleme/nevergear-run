export interface StandingsInput {
  /** Local player's 1-based place among local participants (player + AI rivals). */
  localPlace: number;
  /** Number of local participants (player + AI rivals). */
  localCount: number;
  playerDistance: number;
  finished: boolean;
  myFinishOrder: number | undefined;
  /** Known remote player lap distances keyed by peer id. */
  remotes: ReadonlyMap<number, number>;
  /** Finish orders reported by the relay for remote peers, keyed by peer id. */
  finishOrders: ReadonlyMap<number, number>;
}

/**
 * Combines local rival standings with remote players and relay-confirmed finishes.
 * Finishers replayed by the relay before sending a position count both in `runners` and as ahead
 * while this player is still running.
 */
export function computeStandings({
  localPlace,
  localCount,
  playerDistance,
  finished,
  myFinishOrder,
  remotes,
  finishOrders,
}: StandingsInput): { place: number; runners: number } {
  let unseen = 0;
  for (const id of finishOrders.keys()) {
    if (!remotes.has(id)) unseen += 1;
  }

  let ahead = 0;
  if (finished) {
    // Once across the line the relay's order decides. It sends this player's own finish before
    // any later one, so while that is still on its way every finish already known came first.
    for (const order of finishOrders.values()) {
      if (myFinishOrder === undefined || order < myFinishOrder) ahead += 1;
    }
  } else {
    for (const [id, remoteDistance] of remotes) {
      if (finishOrders.has(id) || remoteDistance > playerDistance) ahead += 1;
    }
    ahead += unseen;
  }

  return { place: localPlace + ahead, runners: localCount + remotes.size + unseen };
}
