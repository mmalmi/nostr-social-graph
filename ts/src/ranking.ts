import { SocialGraphUtils, type PropagationPolicy } from './SocialGraphUtils.js';
import type { SocialGraph } from './SocialGraph.js';

/** Optional, synchronous graph scoring. Import from nostr-social-graph/ranking.
 * No timers, networking, storage, or changes to the supplied graph.
 * Run in a worker for large inputs; cache by root and graph revision in the app.
 */
export interface RankingGraph {
  getRoot(): string;
  getInternalData(): {
    ids: { has(key: string): boolean; id(key: string): number };
    str(id: number): string;
    followedByUser: ReadonlyMap<number, ReadonlySet<number>>;
    mutedByUser: ReadonlyMap<number, ReadonlySet<number>>;
    reportedByUser?: ReadonlyMap<number, ReadonlySet<number>>;
  };
}
export interface RankingLimits {
  maxNodes?: number;
  maxEdges?: number;
  /** Optional propagation filter excluding overmuted nodes and bad-neighborhood bridges. */
  policy?: PropagationPolicy;
  /** Optional extra non-propagating pubkeys (e.g. high-churn `kind 3` bots). */
  extraNonPropagating?: Iterable<string>;
}
export interface RankingOptions {
  algorithm?: 'pagerank' | 'graperank';
  /** PageRank continuation probability; remaining mass restarts at the root. */
  damping?: number;
  /** GrapeRank discount for opinions outside the root. */
  attenuation?: number;
  /** GrapeRank confidence = 1 - rigor ** evidenceWeight. */
  rigor?: number;
  tolerance?: number;
  maxIterations?: number;
  /** Worst-case node + edge visits across iterations, including negative edges. */
  maxWork?: number;
}
export interface RankingSnapshot {
  readonly root: string;
  readonly keys: readonly string[];
  readonly indices: ReadonlyMap<string, number>;
  readonly offsets: Uint32Array;
  readonly targets: Uint32Array;
  readonly muteOffsets: Uint32Array;
  readonly muteTargets: Uint32Array;
  readonly arrayBytes: number;
}
export interface RankingResult {
  readonly algorithm: 'pagerank' | 'graperank';
  readonly root: string;
  readonly iterations: number;
  readonly converged: boolean;
  readonly residual: number;
  readonly nodes: number;
  readonly edges: number;
  readonly work: number;
  /** Typed-array working set, excluding keys, Maps and the caller's graph. */
  readonly workingArrayBytes: number;
  /** Root's direct contribution to one follow, useful as a reference scale. */
  readonly directSeed: number;
  /** Unknown and excluded keys return zero, without registering graph IDs. */
  get(pubkey: string): number;
}

function positiveInteger(value: number, name: string, ceiling = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new RangeError(name);
  return value;
}
function fraction(value: number, name: string) {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) throw new RangeError(name);
  return value;
}

/** Copy reachable follow/mute edges into bounded compact arrays. Root mutes
 * exclude a profile and its outgoing influence; other mutes override that
 * author's follows. Unknown/unreachable mute targets never gain influence.
 * Incomplete snapshots produce incomplete scores. Limits reject, not truncate.
 */
export function createRankingSnapshot(graph: RankingGraph, limits: RankingLimits = {}): RankingSnapshot {
  const maxNodes = positiveInteger(limits.maxNodes ?? 250_000, 'maxNodes', 0xffffffff);
  const maxEdges = positiveInteger(limits.maxEdges ?? 2_000_000, 'maxEdges', 0xffffffff);
  const root = graph.getRoot(), data = graph.getInternalData();
  if (!data.ids.has(root)) throw new Error('Ranking root is absent');
  const rootId = data.ids.id(root), blocked = data.mutedByUser.get(rootId);
  const reportedByUser = data.reportedByUser;
  const rootReports = reportedByUser?.get(rootId);
  const rootFollows = data.followedByUser.get(rootId);
  const masks = limits.policy !== undefined
    ? SocialGraphUtils.computePropagationMasks(
        graph as unknown as SocialGraph,
        limits.policy,
        limits.extraNonPropagating,
      )
    : null;
  const idsAny = data.ids as { isDense?: boolean; denseLength?: number; denseStrings?: readonly (string | undefined)[] | null };
  const denseLen = idsAny.isDense && typeof idsAny.denseLength === 'number' ? idsAny.denseLength : 0;
  const denseStrs = idsAny.denseStrings ?? null;
  const densePos = denseLen > 0 && rootId >= 0 && rootId < denseLen ? new Int32Array(denseLen).fill(-1) : null;
  const sparsePos = densePos === null ? new Map<number, number>([[rootId, 0]]) : null;
  if (densePos !== null) densePos[rootId] = 0;
  const ids = [rootId];
  const followOffsets = [0];
  let inspected = 0, follows = 0;
  const followedByUser = data.followedByUser;
  const mutedByUser = data.mutedByUser;

  for (let head = 0; head < ids.length; head++) {
    const owner = ids[head];
    if (masks !== null && owner !== rootId && masks.nonPropagating.has(owner)) {
      followOffsets.push(follows);
      continue;
    }
    const muted = mutedByUser.get(owner);
    const hasMuted = muted !== undefined && muted.size > 0;
    const followed = followedByUser.get(owner);
    if (followed && followed.size > 0) {
      if (densePos !== null) {
        for (const target of followed) {
          if (++inspected > maxEdges) throw new RangeError('maxEdges');
          const rootReported =
            target !== rootId &&
            rootReports !== undefined &&
            rootReports.has(target) &&
            !(rootFollows?.has(target));
          const policyOvermuted = target !== rootId && masks !== null && masks.overmuted.has(target);
          if (target === owner || (target !== rootId && blocked?.has(target)) || rootReported || policyOvermuted || (hasMuted && muted.has(target))) continue;
          follows++;
          if (target >= 0 && target < denseLen) {
            if (densePos[target] === -1) {
              if (ids.length >= maxNodes) throw new RangeError('maxNodes');
              densePos[target] = ids.length;
              ids.push(target);
            }
          } else {
            throw new RangeError('maxNodes');
          }
        }
      } else {
        for (const target of followed) {
          if (++inspected > maxEdges) throw new RangeError('maxEdges');
          const rootReported =
            target !== rootId &&
            rootReports !== undefined &&
            rootReports.has(target) &&
            !(rootFollows?.has(target));
          const policyOvermuted = target !== rootId && masks !== null && masks.overmuted.has(target);
          if (target === owner || (target !== rootId && blocked?.has(target)) || rootReported || policyOvermuted || (hasMuted && muted.has(target))) continue;
          follows++;
          if (!sparsePos!.has(target)) {
            if (ids.length >= maxNodes) throw new RangeError('maxNodes');
            sparsePos!.set(target, ids.length);
            ids.push(target);
          }
        }
      }
    }
    if (hasMuted) {
      inspected += muted.size;
      if (inspected > maxEdges) throw new RangeError('maxEdges');
    }
    followOffsets.push(follows);
  }
  // Accepted follows always reach another included node, so the traversal
  // already counted them. Only mutes (and active kind 1984 reports) need a pass
  // after reachability is known.
  // Retain one offset per node, never a second growing copy of all edges.
  const n = ids.length;
  const offsets = Uint32Array.from(followOffsets), muteOffsets = new Uint32Array(n + 1);
  if (densePos !== null) {
    for (let i = 0; i < n; i++) {
      let count = muteOffsets[i];
      const id = ids[i];
      const muted = mutedByUser.get(id);
      if (muted && muted.size > 0) {
        for (const target of muted) {
          if (target !== id && target >= 0 && target < denseLen && densePos[target] !== -1) count++;
        }
      }
      const reported = reportedByUser?.get(id);
      if (reported && reported.size > 0) {
        const followed = followedByUser.get(id);
        for (const target of reported) {
          if (
            target !== id &&
            !(muted?.has(target)) &&
            !(followed?.has(target)) &&
            target >= 0 &&
            target < denseLen &&
            densePos[target] !== -1
          ) {
            count++;
          }
        }
      }
      muteOffsets[i + 1] = count;
    }
  } else {
    for (let i = 0; i < n; i++) {
      let count = muteOffsets[i];
      const id = ids[i];
      const muted = mutedByUser.get(id);
      if (muted && muted.size > 0) {
        for (const target of muted) {
          if (target !== id && sparsePos!.has(target)) count++;
        }
      }
      const reported = reportedByUser?.get(id);
      if (reported && reported.size > 0) {
        const followed = followedByUser.get(id);
        for (const target of reported) {
          if (target !== id && !(muted?.has(target)) && !(followed?.has(target)) && sparsePos!.has(target)) {
            count++;
          }
        }
      }
      muteOffsets[i + 1] = count;
    }
  }
  const targets = new Uint32Array(offsets[n]), muteTargets = new Uint32Array(muteOffsets[n]);
  if (densePos !== null) {
    for (let i = 0; i < n; i++) {
      const id = ids[i], muted = mutedByUser.get(id);
      const hasMuted = muted !== undefined && muted.size > 0;
      const followed = followedByUser.get(id);
      const skipFollows = masks !== null && id !== rootId && masks.nonPropagating.has(id);
      if (!skipFollows && followed && followed.size > 0) {
        let f = offsets[i];
        for (const target of followed) {
          if (target !== id && target >= 0 && target < denseLen) {
            const position = densePos[target];
            if (position !== -1 && (!hasMuted || !muted.has(target))) targets[f++] = position;
          }
        }
      }
      let m = muteOffsets[i];
      if (hasMuted) {
        for (const target of muted) {
          if (target !== id && target >= 0 && target < denseLen) {
            const position = densePos[target];
            if (position !== -1) muteTargets[m++] = position;
          }
        }
      }
      const reported = reportedByUser?.get(id);
      if (reported && reported.size > 0) {
        for (const target of reported) {
          if (target !== id && !(muted?.has(target)) && !(followed?.has(target)) && target >= 0 && target < denseLen) {
            const position = densePos[target];
            if (position !== -1) muteTargets[m++] = position;
          }
        }
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      const id = ids[i], muted = mutedByUser.get(id);
      const hasMuted = muted !== undefined && muted.size > 0;
      const followed = followedByUser.get(id);
      const skipFollows = masks !== null && id !== rootId && masks.nonPropagating.has(id);
      if (!skipFollows && followed && followed.size > 0) {
        let f = offsets[i];
        for (const target of followed) {
          const position = sparsePos!.get(target);
          if (target !== id && position !== undefined && (!hasMuted || !muted.has(target))) targets[f++] = position;
        }
      }
      let m = muteOffsets[i];
      if (hasMuted) {
        for (const target of muted) {
          const position = sparsePos!.get(target);
          if (target !== id && position !== undefined) muteTargets[m++] = position;
        }
      }
      const reported = reportedByUser?.get(id);
      if (reported && reported.size > 0) {
        for (const target of reported) {
          const position = sparsePos!.get(target);
          if (target !== id && !(muted?.has(target)) && !(followed?.has(target)) && position !== undefined) {
            muteTargets[m++] = position;
          }
        }
      }
    }
  }
  const keys = new Array<string>(n);
  const indices = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    const key = denseStrs !== null ? denseStrs[id]! : data.str(id);
    keys[i] = key;
    indices.set(key, i);
  }
  return {root, keys, indices, offsets, targets, muteOffsets, muteTargets,
    arrayBytes: offsets.byteLength + targets.byteLength + muteOffsets.byteLength + muteTargets.byteLength};
}

/** Personalized PageRank or a GrapeRank-style capped weighted average.
 * PageRank divides an author's influence among their follow edges and sends
 * dangling mass back to the root. GrapeRank does not conserve aggregate mass:
 * a cap per profile is not a cap on a group of profiles. Neither proves identity.
 * GrapeRank's formula follows the MIT reference credited in ranking-NOTICE.md;
 * this implementation uses simultaneous updates and global convergence.
 */
export function calculateRanking(snapshot: RankingSnapshot, options: RankingOptions = {}): RankingResult {
  const algorithm = options.algorithm ?? 'pagerank';
  if (algorithm !== 'pagerank' && algorithm !== 'graperank') throw new RangeError('algorithm');
  const damping = fraction(options.damping ?? .5, 'damping');
  const attenuation = fraction(options.attenuation ?? .5, 'attenuation');
  const rigor = fraction(options.rigor ?? .5, 'rigor');
  const tolerance = options.tolerance ?? 1e-8;
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance >= 1) throw new RangeError('tolerance');
  const maxIterations = positiveInteger(options.maxIterations ?? 64, 'maxIterations', 10_000);
  const maxWork = positiveInteger(options.maxWork ?? 64_000_000, 'maxWork');
  const {keys, indices, offsets, targets, muteOffsets, muteTargets} = snapshot;
  const n = keys.length, perIteration = n + targets.length + (algorithm === 'graperank' ? muteTargets.length : 0);
  if (perIteration > maxWork) throw new RangeError('maxWork');
  const limit = Math.min(maxIterations, Math.floor(maxWork / perIteration));
  let values = new Float64Array(n), next = new Float64Array(n);
  const weights = algorithm === 'graperank' ? new Float64Array(n) : null;
  const logRigor = algorithm === 'graperank' ? Math.log(rigor) : 0;
  values[0] = 1;
  let iterations = 0, residual = Infinity;
  while (iterations < limit && residual > tolerance) {
    next.fill(0);
    if (algorithm === 'pagerank') {
      next[0] = 1 - damping;
      for (let i = 0; i < n; i++) {
        const mass = damping * values[i];
        if (!mass) continue;
        const start = offsets[i], end = offsets[i + 1], count = end - start;
        if (!count) { next[0] += mass; continue; }
        const contribution = mass / count;
        for (let j = start; j < end; j++) next[targets[j]] += contribution;
      }
    } else {
      const w = weights!;
      w.fill(0);
      for (let i = 0; i < n; i++) {
        const contribution = values[i] * (i === 0 ? 1 : attenuation);
        if (!contribution) continue;
        for (let j = offsets[i], end = offsets[i + 1]; j < end; j++) {
          const target = targets[j]; next[target] += contribution; w[target] += contribution;
        }
        for (let j = muteOffsets[i], end = muteOffsets[i + 1]; j < end; j++) w[muteTargets[j]] += contribution;
      }
      for (let i = 1; i < n; i++) {
        const wi = w[i];
        next[i] = wi ? next[i] / wi * -Math.expm1(logRigor * wi) : 0;
      }
      next[0] = 1;
    }
    residual = 0;
    for (let i = 0; i < n; i++) residual += Math.abs(next[i] - values[i]);
    [values, next] = [next, values]; iterations++;
  }
  const directCount = offsets[1] - offsets[0];
  return {algorithm, root: snapshot.root, nodes: n, edges: targets.length + muteTargets.length,
    iterations, converged: residual <= tolerance, residual, work: iterations * perIteration,
    workingArrayBytes: snapshot.arrayBytes + values.byteLength + next.byteLength + (weights?.byteLength ?? 0),
    directSeed: algorithm === 'pagerank' ? (directCount ? (1 - damping) * damping / directCount : 0) : 1 - rigor,
    get: pubkey => { const index = indices.get(pubkey); return index === undefined ? 0 : values[index]; }};
}
