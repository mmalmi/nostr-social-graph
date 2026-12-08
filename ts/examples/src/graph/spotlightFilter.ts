import type { SpotlightConnectionItem, SpotlightConnectionsResult } from "../worker/protocol";

export interface SpotlightFilter {
  mutual: boolean;
  outgoing: boolean;
  incoming: boolean;
}

export const DEFAULT_SPOTLIGHT_FILTER: Readonly<SpotlightFilter> = {
  mutual: true,
  outgoing: true,
  incoming: false,
};

export function resolveInitialSpotlightFilter(
  counts: Pick<SpotlightConnectionsResult, "mutualCount" | "outgoingCount" | "incomingCount">
): SpotlightFilter {
  if (counts.mutualCount === 0 && counts.outgoingCount === 0 && counts.incomingCount > 0) {
    return { mutual: false, outgoing: false, incoming: true };
  }
  return { ...DEFAULT_SPOTLIGHT_FILTER };
}

/**
 * Filter and cap prioritized spotlight connections for crisp rendering while preserving
 * category priority (mutuals -> outgoing -> incoming) and spilling unused budget across
 * active categories.
 */
export function selectSpotlightConnections(
  connections: readonly SpotlightConnectionItem[],
  filter: SpotlightFilter,
  maxTotal = 180
): SpotlightConnectionItem[] {
  const cap = Math.max(0, maxTotal);
  if (cap === 0 || (!filter.mutual && !filter.outgoing && !filter.incoming)) {
    return [];
  }

  const mutuals: SpotlightConnectionItem[] = [];
  const outgoing: SpotlightConnectionItem[] = [];
  const incoming: SpotlightConnectionItem[] = [];

  for (let i = 0; i < connections.length; i++) {
    const c = connections[i];
    if (c.dir === 1 && filter.mutual) mutuals.push(c);
    else if (c.dir === 2 && filter.outgoing) outgoing.push(c);
    else if (c.dir === 3 && filter.incoming) incoming.push(c);
  }

  const activeCount =
    (filter.mutual ? 1 : 0) + (filter.outgoing ? 1 : 0) + (filter.incoming ? 1 : 0);

  if (activeCount === 1) {
    const single = filter.mutual ? mutuals : filter.outgoing ? outgoing : incoming;
    return single.slice(0, cap);
  }

  // Base budgets when multiple categories are active (spillover handles imbalance cleanly)
  let baseM = 0;
  let baseO = 0;
  let baseI = 0;
  if (activeCount === 3) {
    baseM = Math.round(cap * 0.45);
    baseO = Math.round(cap * 0.28);
    baseI = cap - baseM - baseO;
  } else if (filter.mutual && filter.outgoing) {
    baseM = Math.round(cap * 0.6);
    baseO = cap - baseM;
  } else if (filter.mutual && filter.incoming) {
    baseM = Math.round(cap * 0.56);
    baseI = cap - baseM;
  } else {
    baseO = Math.round(cap * 0.52);
    baseI = cap - baseO;
  }

  let takeM = Math.min(mutuals.length, baseM);
  let takeO = Math.min(outgoing.length, baseO);
  let takeI = Math.min(incoming.length, baseI);

  let remaining = cap - (takeM + takeO + takeI);
  if (remaining > 0 && filter.mutual && takeM < mutuals.length) {
    const extra = Math.min(remaining, mutuals.length - takeM);
    takeM += extra;
    remaining -= extra;
  }
  if (remaining > 0 && filter.outgoing && takeO < outgoing.length) {
    const extra = Math.min(remaining, outgoing.length - takeO);
    takeO += extra;
    remaining -= extra;
  }
  if (remaining > 0 && filter.incoming && takeI < incoming.length) {
    const extra = Math.min(remaining, incoming.length - takeI);
    takeI += extra;
    remaining -= extra;
  }

  const result: SpotlightConnectionItem[] = [];
  for (let i = 0; i < takeM; i++) result.push(mutuals[i]);
  for (let i = 0; i < takeO; i++) result.push(outgoing[i]);
  for (let i = 0; i < takeI; i++) result.push(incoming[i]);
  return result;
}
