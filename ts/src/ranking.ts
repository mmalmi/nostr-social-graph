import { SocialGraphUtils, type PropagationPolicy } from './SocialGraphUtils.js';
import type { SocialGraph } from './SocialGraph.js';

/** Optional, synchronous graph scoring and PPR/BFS graph building.
 * Import from nostr-social-graph/ranking.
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
  /** Include negative mute/report CSR arrays needed by GrapeRank (default true). Set false for PageRank-only snapshots. */
  includeMutes?: boolean;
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

export const DEFAULT_PPR_DAMPING = 0.5;
export const DEFAULT_PPR_MIN_RANK_RATIO = 1e-9;
export const DEFAULT_PPR_BFS_WARMUP_DISTANCE = 2;
export const DEFAULT_PPR_TOLERANCE = 1e-8;
export const DEFAULT_PPR_MAX_ITERATIONS = 64;
const PPR_THRESHOLD_REF_DIRECT_COUNT = 200;

export type GraphBuilderMode = 'ppr' | 'bfs';
export type GraphBuildStage = 'policy_masks' | 'frontier_bfs' | 'page_rank' | 'finalize';

export interface GraphBuildProgress {
  readonly stage: GraphBuildStage;
  /** Normalized overall progress in `[0, 1]`. */
  readonly progress: number;
  readonly completed: number;
  readonly total: number;
}

export interface GraphBuildOptions {
  /** Graph builder strategy (`'ppr'` by default, `'bfs'` optional). */
  mode?: GraphBuilderMode;
  maxDistance?: number;
  /** Propagation filter (defaults to standard overmute + bad-neighborhood bridge rules). */
  policy?: PropagationPolicy;
  /** Extra non-propagating pubkeys (e.g. high-churn `kind 3` bots). */
  extraNonPropagating?: Iterable<string>;
  pprDamping?: number;
  pprMinRankRatio?: number;
  pprBfsWarmupDistance?: number;
  pprTolerance?: number;
  pprMaxIterations?: number;
  onProgress?: (progress: GraphBuildProgress) => void;
}

export interface GraphBuildResult {
  readonly users: string[];
  readonly mode: GraphBuilderMode;
  readonly directSeed: number;
  readonly pprIterations: number;
  readonly pprConverged: boolean;
  readonly candidateNodes: number;
  readonly filteredOutByPpr: number;
}

const SLAB_LEN = 262_144;

class Uint32SlabWriter {
  private readonly slabs: Uint32Array[] = [];
  private current = new Uint32Array(SLAB_LEN);
  private offset = 0;
  public length = 0;

  push(value: number): void {
    if (this.offset === SLAB_LEN) {
      this.slabs.push(this.current);
      this.current = new Uint32Array(SLAB_LEN);
      this.offset = 0;
    }
    this.current[this.offset++] = value;
    this.length++;
  }

  toUint32Array(): Uint32Array {
    if (this.slabs.length === 0) {
      return this.current.slice(0, this.offset);
    }
    const out = new Uint32Array(this.length);
    let pos = 0;
    for (let i = 0; i < this.slabs.length; i++) {
      out.set(this.slabs[i], pos);
      pos += SLAB_LEN;
    }
    if (this.offset > 0) {
      out.set(this.current.subarray(0, this.offset), pos);
    }
    return out;
  }
}

function positiveInteger(value: number, name: string, ceiling = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new RangeError(name);
  return value;
}
function fraction(value: number, name: string) {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) throw new RangeError(name);
  return value;
}

function buildExclusionSets(
  graph: RankingGraph,
  rootId: number,
  denseLen: number,
  policy?: PropagationPolicy,
  extraNonPropagating?: Iterable<string>,
): {
  denseExcluded: Uint8Array | null;
  sparseExcluded: Set<number> | null;
  denseNonProp: Uint8Array | null;
  sparseNonProp: Set<number> | null;
} {
  const data = graph.getInternalData();
  const masks = policy !== undefined
    ? SocialGraphUtils.computePropagationMasks(
        graph as unknown as SocialGraph,
        policy,
        extraNonPropagating,
      )
    : null;
  const useDense = denseLen > 0 && rootId >= 0 && rootId < denseLen;
  const denseExcluded = useDense ? new Uint8Array(denseLen) : null;
  const sparseExcluded = useDense ? null : new Set<number>();
  const denseNonProp = useDense && masks !== null ? new Uint8Array(denseLen) : null;
  const sparseNonProp = !useDense && masks !== null ? new Set<number>() : null;

  const markExcluded = (id: number) => {
    if (id === rootId) return;
    if (denseExcluded !== null) {
      if (id >= 0 && id < denseLen) denseExcluded[id] = 1;
    } else {
      sparseExcluded!.add(id);
    }
  };

  if (masks !== null) {
    if (useDense) {
      for (let id = 0; id < denseLen; id++) {
        if (id !== rootId) {
          if (masks.overmuted.has(id)) denseExcluded![id] = 1;
          if (masks.nonPropagating.has(id)) denseNonProp![id] = 1;
        }
      }
    } else {
      // Sparse fallback: check against known muted/reported and bridge sets.
      const graphAny = graph as unknown as {
        userMutedBy?: Map<number, unknown>;
        userReportedBy?: Map<number, unknown>;
      };
      if (graphAny.userMutedBy) {
        for (const id of graphAny.userMutedBy.keys()) {
          if (id !== rootId && masks.overmuted.has(id)) sparseExcluded!.add(id);
        }
      }
      if (graphAny.userReportedBy) {
        for (const id of graphAny.userReportedBy.keys()) {
          if (id !== rootId && masks.overmuted.has(id)) sparseExcluded!.add(id);
        }
      }
      for (let i = 0; i < masks.bridges.length; i++) {
        const b = masks.bridges[i];
        if (b !== rootId) sparseNonProp!.add(b);
      }
      if (extraNonPropagating) {
        for (const pk of extraNonPropagating) {
          if (data.ids.has(pk)) {
            const id = data.ids.id(pk);
            if (id !== rootId) sparseNonProp!.add(id);
          }
        }
      }
    }
  }

  const blocked = data.mutedByUser.get(rootId);
  if (blocked) {
    for (const target of blocked) markExcluded(target);
  }
  const rootReports = data.reportedByUser?.get(rootId);
  if (rootReports && rootReports.size > 0) {
    const rootFollows = data.followedByUser.get(rootId);
    for (const target of rootReports) {
      if (!(rootFollows?.has(target))) markExcluded(target);
    }
  }

  return { denseExcluded, sparseExcluded, denseNonProp, sparseNonProp };
}

/** Copy reachable follow/mute edges into bounded compact arrays. Root mutes
 * exclude a profile and its outgoing influence; other mutes override that
 * author's follows. Unknown/unreachable mute targets never gain influence.
 * Incomplete snapshots produce incomplete scores. Limits reject, not truncate.
 */
export function createRankingSnapshot(graph: RankingGraph, limits: RankingLimits = {}): RankingSnapshot {
  const maxNodes = positiveInteger(limits.maxNodes ?? 250_000, 'maxNodes', 0xffffffff);
  const maxEdges = positiveInteger(limits.maxEdges ?? 2_000_000, 'maxEdges', 0xffffffff);
  const includeMutes = limits.includeMutes !== false;
  const root = graph.getRoot(), data = graph.getInternalData();
  if (!data.ids.has(root)) throw new Error('Ranking root is absent');
  const rootId = data.ids.id(root);
  const idsAny = data.ids as { isDense?: boolean; denseLength?: number; denseStrings?: readonly (string | undefined)[] | null };
  const denseLen = idsAny.isDense && typeof idsAny.denseLength === 'number' ? idsAny.denseLength : 0;
  const denseStrs = idsAny.denseStrings ?? null;
  const useDense = denseLen > 0 && rootId >= 0 && rootId < denseLen;

  const { denseExcluded, sparseExcluded, denseNonProp, sparseNonProp } = buildExclusionSets(
    graph,
    rootId,
    useDense ? denseLen : 0,
    limits.policy,
    limits.extraNonPropagating,
  );

  const densePos = useDense ? new Int32Array(denseLen).fill(-1) : null;
  const sparsePos = useDense ? null : new Map<number, number>([[rootId, 0]]);
  if (densePos !== null) densePos[rootId] = 0;
  const ids: number[] = [rootId];
  const followOffsets: number[] = [0];
  const targetWriter = new Uint32SlabWriter();
  let inspected = 0;
  const followedByUser = data.followedByUser;
  const mutedByUser = data.mutedByUser;
  const reportedByUser = data.reportedByUser;

  // Single-pass BFS + CSR edge collection (halves Set<number> traversal vs 2-pass)
  for (let head = 0; head < ids.length; head++) {
    const owner = ids[head];
    const skipOutgoing =
      owner !== rootId &&
      ((denseNonProp !== null && denseNonProp[owner] !== 0) ||
        (sparseNonProp !== null && sparseNonProp.has(owner)));
    if (skipOutgoing) {
      followOffsets.push(targetWriter.length);
      continue;
    }
    const muted = mutedByUser.get(owner);
    const hasMuted = muted !== undefined && muted.size > 0;
    const followed = followedByUser.get(owner);
    if (followed && followed.size > 0) {
      if (densePos !== null) {
        const excl = denseExcluded!;
        if (!hasMuted) {
          for (const target of followed) {
            if (++inspected > maxEdges) throw new RangeError('maxEdges');
            if (target === owner) continue;
            if (target < 0 || target >= denseLen) throw new RangeError('maxNodes');
            if (excl[target] !== 0) continue;
            let pos = densePos[target];
            if (pos === -1) {
              if (ids.length >= maxNodes) throw new RangeError('maxNodes');
              pos = ids.length;
              densePos[target] = pos;
              ids.push(target);
            }
            targetWriter.push(pos);
          }
        } else {
          for (const target of followed) {
            if (++inspected > maxEdges) throw new RangeError('maxEdges');
            if (target === owner) continue;
            if (target < 0 || target >= denseLen) throw new RangeError('maxNodes');
            if (excl[target] !== 0 || muted.has(target)) continue;
            let pos = densePos[target];
            if (pos === -1) {
              if (ids.length >= maxNodes) throw new RangeError('maxNodes');
              pos = ids.length;
              densePos[target] = pos;
              ids.push(target);
            }
            targetWriter.push(pos);
          }
        }
      } else {
        const excl = sparseExcluded!;
        for (const target of followed) {
          if (++inspected > maxEdges) throw new RangeError('maxEdges');
          if (target === owner || excl.has(target) || (hasMuted && muted.has(target))) continue;
          let pos = sparsePos!.get(target);
          if (pos === undefined) {
            if (ids.length >= maxNodes) throw new RangeError('maxNodes');
            pos = ids.length;
            sparsePos!.set(target, pos);
            ids.push(target);
          }
          targetWriter.push(pos);
        }
      }
    }
    if (hasMuted) {
      inspected += muted.size;
      if (inspected > maxEdges) throw new RangeError('maxEdges');
    }
    followOffsets.push(targetWriter.length);
  }

  const n = ids.length;
  const offsets = Uint32Array.from(followOffsets);
  const targets = targetWriter.toUint32Array();
  const muteOffsets = new Uint32Array(n + 1);
  let muteTargets: Uint32Array;

  if (!includeMutes) {
    muteTargets = new Uint32Array(0);
  } else {
    const muteWriter = new Uint32SlabWriter();
    if (densePos !== null) {
      for (let i = 0; i < n; i++) {
        const id = ids[i];
        const muted = mutedByUser.get(id);
        const hasMuted = muted !== undefined && muted.size > 0;
        if (hasMuted) {
          for (const target of muted) {
            if (target !== id && target >= 0 && target < denseLen) {
              const position = densePos[target];
              if (position !== -1) muteWriter.push(position);
            }
          }
        }
        const reported = reportedByUser?.get(id);
        if (reported && reported.size > 0) {
          const followed = followedByUser.get(id);
          for (const target of reported) {
            if (
              target !== id &&
              !(hasMuted && muted.has(target)) &&
              !(followed?.has(target)) &&
              target >= 0 &&
              target < denseLen
            ) {
              const position = densePos[target];
              if (position !== -1) muteWriter.push(position);
            }
          }
        }
        muteOffsets[i + 1] = muteWriter.length;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const id = ids[i];
        const muted = mutedByUser.get(id);
        const hasMuted = muted !== undefined && muted.size > 0;
        if (hasMuted) {
          for (const target of muted) {
            if (target !== id) {
              const position = sparsePos!.get(target);
              if (position !== undefined) muteWriter.push(position);
            }
          }
        }
        const reported = reportedByUser?.get(id);
        if (reported && reported.size > 0) {
          const followed = followedByUser.get(id);
          for (const target of reported) {
            if (target !== id && !(hasMuted && muted.has(target)) && !(followed?.has(target))) {
              const position = sparsePos!.get(target);
              if (position !== undefined) muteWriter.push(position);
            }
          }
        }
        muteOffsets[i + 1] = muteWriter.length;
      }
    }
    muteTargets = muteWriter.toUint32Array();
  }

  const keys = new Array<string>(n);
  const indices = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    const key = denseStrs !== null ? denseStrs[id]! : data.str(id);
    keys[i] = key;
    indices.set(key, i);
  }
  return {
    root,
    keys,
    indices,
    offsets,
    targets,
    muteOffsets,
    muteTargets,
    arrayBytes:
      offsets.byteLength + targets.byteLength + muteOffsets.byteLength + muteTargets.byteLength,
  };
}

function runPageRankLoop(
  n: number,
  offsets: Uint32Array,
  targets: Uint32Array,
  damping: number,
  tolerance: number,
  limit: number,
  onIteration?: (iteration: number, maxIterations: number) => void,
): { values: Float64Array; iterations: number; residual: number; directSeed: number } {
  let values = new Float64Array(n);
  let next = new Float64Array(n);
  const scales = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const deg = offsets[i + 1] - offsets[i];
    scales[i] = deg > 0 ? damping / deg : 0;
  }
  values[0] = 1;
  const restart = 1 - damping;
  let iterations = 0;
  let residual = Infinity;
  while (iterations < limit && residual > tolerance) {
    let danglingSum = 0;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (v === 0) continue;
      const scale = scales[i];
      if (scale === 0) {
        danglingSum += v;
      } else {
        const contribution = v * scale;
        const start = offsets[i];
        const end = offsets[i + 1];
        let j = start;
        const end4 = end - 3;
        for (; j < end4; j += 4) {
          next[targets[j]] += contribution;
          next[targets[j + 1]] += contribution;
          next[targets[j + 2]] += contribution;
          next[targets[j + 3]] += contribution;
        }
        for (; j < end; j++) {
          next[targets[j]] += contribution;
        }
      }
    }
    next[0] += restart + damping * danglingSum;
    residual = 0;
    for (let i = 0; i < n; i++) {
      const diff = next[i] - values[i];
      residual += diff < 0 ? -diff : diff;
      values[i] = 0;
    }
    const tmp = values;
    values = next;
    next = tmp;
    iterations++;
    onIteration?.(iterations, limit);
  }
  const directCount = n > 0 ? offsets[1] - offsets[0] : 0;
  const directSeed = directCount > 0 ? (1 - damping) * damping / directCount : 0;
  return { values, iterations, residual, directSeed };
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
  const { keys, indices, offsets, targets, muteOffsets, muteTargets } = snapshot;
  const n = keys.length;
  const perIteration = n + targets.length + (algorithm === 'graperank' ? muteTargets.length : 0);
  if (perIteration > maxWork) throw new RangeError('maxWork');
  const limit = Math.min(maxIterations, Math.floor(maxWork / perIteration));

  if (algorithm === 'pagerank') {
    const { values, iterations, residual, directSeed } = runPageRankLoop(
      n,
      offsets,
      targets,
      damping,
      tolerance,
      limit,
    );
    return {
      algorithm,
      root: snapshot.root,
      nodes: n,
      edges: targets.length + muteTargets.length,
      iterations,
      converged: residual <= tolerance,
      residual,
      work: iterations * perIteration,
      workingArrayBytes: snapshot.arrayBytes + values.byteLength * 3,
      directSeed,
      get: (pubkey) => {
        const index = indices.get(pubkey);
        return index === undefined ? 0 : values[index];
      },
    };
  }

  let values = new Float64Array(n), next = new Float64Array(n);
  const weights = new Float64Array(n);
  const logRigor = Math.log(rigor);
  values[0] = 1;
  let iterations = 0, residual = Infinity;
  while (iterations < limit && residual > tolerance) {
    next.fill(0);
    weights.fill(0);
    for (let i = 0; i < n; i++) {
      const contribution = values[i] * (i === 0 ? 1 : attenuation);
      if (!contribution) continue;
      for (let j = offsets[i], end = offsets[i + 1]; j < end; j++) {
        const target = targets[j];
        next[target] += contribution;
        weights[target] += contribution;
      }
      for (let j = muteOffsets[i], end = muteOffsets[i + 1]; j < end; j++) {
        weights[muteTargets[j]] += contribution;
      }
    }
    for (let i = 1; i < n; i++) {
      const wi = weights[i];
      next[i] = wi ? (next[i] / wi) * -Math.expm1(logRigor * wi) : 0;
    }
    next[0] = 1;
    residual = 0;
    for (let i = 0; i < n; i++) residual += Math.abs(next[i] - values[i]);
    [values, next] = [next, values];
    iterations++;
  }
  return {
    algorithm,
    root: snapshot.root,
    nodes: n,
    edges: targets.length + muteTargets.length,
    iterations,
    converged: residual <= tolerance,
    residual,
    work: iterations * perIteration,
    workingArrayBytes: snapshot.arrayBytes + values.byteLength + next.byteLength + weights.byteLength,
    directSeed: 1 - rigor,
    get: (pubkey) => {
      const index = indices.get(pubkey);
      return index === undefined ? 0 : values[index];
    },
  };
}

interface CleanPassResult {
  order: number[];
  distances: number[];
  denseNonProp: Uint8Array | null;
  sparseNonProp: Set<number> | null;
  scores: Float64Array | null;
  directSeed: number;
  minScore: number;
  pprIterations: number;
  pprConverged: boolean;
  ranPpr: boolean;
  denseStrs: readonly (string | undefined)[] | null;
}

function runCleanGraphPass(
  graph: RankingGraph,
  options: GraphBuildOptions,
): CleanPassResult {
  const mode: GraphBuilderMode = options.mode ?? 'ppr';
  const maxDistance = options.maxDistance;
  const policy = options.policy ?? {};
  const damping =
    options.pprDamping !== undefined &&
    Number.isFinite(options.pprDamping) &&
    options.pprDamping > 0 &&
    options.pprDamping < 1
      ? options.pprDamping
      : DEFAULT_PPR_DAMPING;
  const tolerance =
    options.pprTolerance !== undefined &&
    Number.isFinite(options.pprTolerance) &&
    options.pprTolerance > 0 &&
    options.pprTolerance < 1
      ? options.pprTolerance
      : DEFAULT_PPR_TOLERANCE;
  const maxIterations =
    options.pprMaxIterations !== undefined &&
    Number.isSafeInteger(options.pprMaxIterations) &&
    options.pprMaxIterations >= 1
      ? Math.min(options.pprMaxIterations, 10_000)
      : DEFAULT_PPR_MAX_ITERATIONS;
  const minRankRatio =
    options.pprMinRankRatio !== undefined &&
    Number.isFinite(options.pprMinRankRatio) &&
    options.pprMinRankRatio > 0
      ? options.pprMinRankRatio
      : options.pprMinRankRatio === 0
        ? 0
        : DEFAULT_PPR_MIN_RANK_RATIO;
  const warmupDistance =
    options.pprBfsWarmupDistance !== undefined &&
    Number.isSafeInteger(options.pprBfsWarmupDistance) &&
    options.pprBfsWarmupDistance >= 0
      ? options.pprBfsWarmupDistance
      : DEFAULT_PPR_BFS_WARMUP_DISTANCE;
  const onProgress = options.onProgress;

  const root = graph.getRoot();
  const data = graph.getInternalData();
  if (!data.ids.has(root)) {
    return {
      order: [],
      distances: [],
      denseNonProp: null,
      sparseNonProp: null,
      scores: null,
      directSeed: 0,
      minScore: 0,
      pprIterations: 0,
      pprConverged: true,
      ranPpr: false,
      denseStrs: null,
    };
  }
  const rootId = data.ids.id(root);
  const idsAny = data.ids as {
    isDense?: boolean;
    denseLength?: number;
    denseStrings?: readonly (string | undefined)[] | null;
  };
  const denseLen = idsAny.isDense && typeof idsAny.denseLength === 'number' ? idsAny.denseLength : 0;
  const denseStrs = idsAny.denseStrings ?? null;
  const useDense = denseLen > 0 && rootId >= 0 && rootId < denseLen;
  const totalHint = Math.max(1, denseLen || data.followedByUser.size);

  onProgress?.({ stage: 'policy_masks', progress: 0, completed: 0, total: totalHint });
  const { denseExcluded, sparseExcluded, denseNonProp, sparseNonProp } = buildExclusionSets(
    graph,
    rootId,
    useDense ? denseLen : 0,
    policy,
    options.extraNonPropagating,
  );
  onProgress?.({ stage: 'policy_masks', progress: 0.1, completed: totalHint, total: totalHint });

  const needCsr =
    mode === 'ppr' &&
    minRankRatio > 0 &&
    (maxDistance === undefined || maxDistance > warmupDistance);

  const densePos = useDense ? new Int32Array(denseLen).fill(-1) : null;
  const sparsePos = useDense ? null : new Map<number, number>([[rootId, 0]]);
  if (densePos !== null) densePos[rootId] = 0;

  const order: number[] = [rootId];
  const distances: number[] = [0];
  const followOffsets: number[] = needCsr ? [0] : [];
  const targetWriter = needCsr ? new Uint32SlabWriter() : null;
  const followedByUser = data.followedByUser;
  const mutedByUser = data.mutedByUser;

  let maxReachedDistance = 0;
  const bfsSpan = needCsr ? 0.35 : 0.75;
  const bfsStride = Math.max(4_096, Math.floor(totalHint / 12));

  for (let head = 0; head < order.length; head++) {
    const owner = order[head];
    const dist = distances[head];
    const atLimit = maxDistance !== undefined && dist >= maxDistance;
    const skipOutgoing =
      owner !== rootId &&
      ((denseNonProp !== null && denseNonProp[owner] !== 0) ||
        (sparseNonProp !== null && sparseNonProp.has(owner)));

    if (!skipOutgoing && (!atLimit || needCsr)) {
      const followed = followedByUser.get(owner);
      if (followed && followed.size > 0) {
        const nextDist = dist + 1;
        if (needCsr) {
          const muted = mutedByUser.get(owner);
          const hasMuted = muted !== undefined && muted.size > 0;
          if (!atLimit) {
            if (densePos !== null) {
              const excl = denseExcluded!;
              for (const target of followed) {
                if (target === owner || target < 0 || target >= denseLen) continue;
                if (excl[target] !== 0 || (hasMuted && muted.has(target))) continue;
                let pos = densePos[target];
                if (pos === -1) {
                  pos = order.length;
                  densePos[target] = pos;
                  order.push(target);
                  distances.push(nextDist);
                  if (nextDist > maxReachedDistance) maxReachedDistance = nextDist;
                }
                targetWriter!.push(pos);
              }
            } else {
              const excl = sparseExcluded!;
              for (const target of followed) {
                if (target === owner || excl.has(target) || (hasMuted && muted.has(target))) continue;
                let pos = sparsePos!.get(target);
                if (pos === undefined) {
                  pos = order.length;
                  sparsePos!.set(target, pos);
                  order.push(target);
                  distances.push(nextDist);
                  if (nextDist > maxReachedDistance) maxReachedDistance = nextDist;
                }
                targetWriter!.push(pos);
              }
            }
          } else if (densePos !== null) {
            const excl = denseExcluded!;
            for (const target of followed) {
              if (target === owner || target < 0 || target >= denseLen) continue;
              if (excl[target] !== 0 || (hasMuted && muted.has(target))) continue;
              const pos = densePos[target];
              if (pos !== -1) targetWriter!.push(pos);
            }
          } else {
            const excl = sparseExcluded!;
            for (const target of followed) {
              if (target === owner || excl.has(target) || (hasMuted && muted.has(target))) continue;
              const pos = sparsePos!.get(target);
              if (pos !== undefined) targetWriter!.push(pos);
            }
          }
        } else if (densePos !== null) {
          const excl = denseExcluded!;
          for (const target of followed) {
            if (target < 0 || target >= denseLen || excl[target] !== 0) continue;
            if (densePos[target] === -1) {
              densePos[target] = order.length;
              order.push(target);
              distances.push(nextDist);
              if (nextDist > maxReachedDistance) maxReachedDistance = nextDist;
            }
          }
        } else {
          const excl = sparseExcluded!;
          for (const target of followed) {
            if (excl.has(target) || sparsePos!.has(target)) continue;
            sparsePos!.set(target, order.length);
            order.push(target);
            distances.push(nextDist);
            if (nextDist > maxReachedDistance) maxReachedDistance = nextDist;
          }
        }
      }
    }

    if (needCsr) followOffsets.push(targetWriter!.length);
    if (onProgress && head > 0 && head % bfsStride === 0) {
      const denom = Math.max(1, order.length);
      onProgress({
        stage: 'frontier_bfs',
        progress: 0.1 + bfsSpan * Math.min(1, head / denom),
        completed: head,
        total: denom,
      });
    }
  }

  const n = order.length;
  onProgress?.({ stage: 'frontier_bfs', progress: 0.1 + bfsSpan, completed: n, total: n });

  if (!needCsr || maxReachedDistance <= warmupDistance) {
    return {
      order,
      distances,
      denseNonProp,
      sparseNonProp,
      scores: null,
      directSeed: 0,
      minScore: 0,
      pprIterations: 0,
      pprConverged: true,
      ranPpr: false,
      denseStrs,
    };
  }

  const offsets = Uint32Array.from(followOffsets);
  const targets = targetWriter!.toUint32Array();
  const pr = runPageRankLoop(
    n,
    offsets,
    targets,
    damping,
    tolerance,
    maxIterations,
    onProgress
      ? (iter, maxIter) => {
          const denom = Math.max(iter, Math.min(maxIter, 24));
          onProgress({
            stage: 'page_rank',
            progress: 0.45 + 0.4 * Math.min(1, iter / denom),
            completed: iter,
            total: maxIter,
          });
        }
      : undefined,
  );
  const directCount = offsets.length > 1 ? offsets[1] - offsets[0] : 0;
  let warmupCount = 0;
  for (let i = 0; i < distances.length; i++) {
    const d = distances[i];
    if (d > 0 && d <= warmupDistance) warmupCount++;
  }
  const effectiveDirectCount = Math.max(
    directCount,
    Math.min(warmupCount, PPR_THRESHOLD_REF_DIRECT_COUNT),
  );
  const thresholdSeed =
    effectiveDirectCount > 0 ? ((1 - damping) * damping) / effectiveDirectCount : 0;
  return {
    order,
    distances,
    denseNonProp,
    sparseNonProp,
    scores: pr.values,
    directSeed: pr.directSeed,
    minScore: thresholdSeed * minRankRatio,
    pprIterations: pr.iterations,
    pprConverged: pr.residual <= tolerance,
    ranPpr: true,
    denseStrs,
  };
}

/** Build clean reachable users using Personalized PageRank (default) or BFS
 * while enforcing PropagationPolicy (overmuted exclusion, root mutes, active
 * NIP-56 reports, bad-neighborhood bridges, and extraNonPropagating).
 * Zero intermediate pubkey string or Map allocations.
 */
export function buildGraphUsers(
  graph: RankingGraph,
  options: GraphBuildOptions = {},
): GraphBuildResult {
  const mode: GraphBuilderMode = options.mode ?? 'ppr';
  const warmupDistance = options.pprBfsWarmupDistance ?? DEFAULT_PPR_BFS_WARMUP_DISTANCE;
  const pass = runCleanGraphPass(graph, options);
  const data = graph.getInternalData();
  const n = pass.order.length;
  const users: string[] = [];
  let filteredOutByPpr = 0;
  const stride = Math.max(4_096, Math.floor(n / 8));

  for (let i = 0; i < n; i++) {
    const admitted =
      !pass.ranPpr ||
      pass.distances[i] <= warmupDistance ||
      pass.scores![i] >= pass.minScore;
    if (admitted) {
      const id = pass.order[i];
      const key = pass.denseStrs !== null ? pass.denseStrs[id] : data.str(id);
      if (key !== undefined) users.push(key);
    } else {
      filteredOutByPpr++;
    }
    if (options.onProgress && i > 0 && i % stride === 0) {
      options.onProgress({
        stage: 'finalize',
        progress: 0.85 + 0.15 * (i / Math.max(1, n)),
        completed: i,
        total: n,
      });
    }
  }
  options.onProgress?.({ stage: 'finalize', progress: 1, completed: n, total: n });

  return {
    users,
    mode,
    directSeed: pass.directSeed,
    pprIterations: pass.pprIterations,
    pprConverged: pass.pprConverged,
    candidateNodes: n,
    filteredOutByPpr,
  };
}

/** Return the clean crawl frontier at `distance`, excluding overmuted users,
 * bad-neighborhood bridges, extraNonPropagating accounts, and (in PPR mode
 * past warmup distance) accounts below the PPR threshold.
 */
export function crawlFrontierAtDistance(
  graph: RankingGraph,
  distance: number,
  options: GraphBuildOptions = {},
): string[] {
  if (distance === 0) {
    const root = graph.getRoot();
    options.onProgress?.({ stage: 'finalize', progress: 1, completed: 1, total: 1 });
    return graph.getInternalData().ids.has(root) ? [root] : [];
  }
  const warmupDistance = options.pprBfsWarmupDistance ?? DEFAULT_PPR_BFS_WARMUP_DISTANCE;
  const pass = runCleanGraphPass(graph, { ...options, maxDistance: distance });
  const data = graph.getInternalData();
  const rootId = data.ids.id(graph.getRoot());
  const frontier: string[] = [];
  for (let i = 0; i < pass.order.length; i++) {
    if (pass.distances[i] !== distance) continue;
    const id = pass.order[i];
    if (
      id !== rootId &&
      ((pass.denseNonProp !== null && pass.denseNonProp[id] !== 0) ||
        (pass.sparseNonProp !== null && pass.sparseNonProp.has(id)))
    ) {
      continue;
    }
    if (pass.ranPpr && distance > warmupDistance && pass.scores![i] < pass.minScore) {
      continue;
    }
    const key = pass.denseStrs !== null ? pass.denseStrs[id] : data.str(id);
    if (key !== undefined) frontier.push(key);
  }
  options.onProgress?.({
    stage: 'finalize',
    progress: 1,
    completed: frontier.length,
    total: frontier.length,
  });
  return frontier;
}

export interface PprAdmittedMask {
  denseBits: Uint32Array | null;
  denseLen: number;
  sparseSet: Set<number> | null;
}

/**
 * Compute a compact bitset of numeric user IDs admitted by Personalized PageRank
 * under the default propagation policy (no pubkey string allocations).
 */
export function computePprAdmittedMask(
  graph: RankingGraph,
  minRankRatio = DEFAULT_PPR_MIN_RANK_RATIO,
): PprAdmittedMask {
  const warmupDistance = DEFAULT_PPR_BFS_WARMUP_DISTANCE;
  const pass = runCleanGraphPass(graph, {
    mode: 'ppr',
    pprMinRankRatio: minRankRatio,
    pprBfsWarmupDistance: warmupDistance,
  });
  const idsAny = graph.getInternalData().ids as { isDense?: boolean; denseLength?: number };
  const denseLen = idsAny.isDense && typeof idsAny.denseLength === 'number' ? idsAny.denseLength : 0;
  if (denseLen > 0) {
    const denseBits = new Uint32Array((denseLen + 31) >>> 5);
    const order = pass.order;
    const dists = pass.distances;
    const scores = pass.scores;
    const minScore = pass.minScore;
    const ranPpr = pass.ranPpr;
    for (let i = 0; i < order.length; i++) {
      if (!ranPpr || dists[i] <= warmupDistance || scores![i] >= minScore) {
        const id = order[i];
        if (id >= 0 && id < denseLen) {
          denseBits[id >>> 5] |= 1 << (id & 31);
        }
      }
    }
    return { denseBits, denseLen, sparseSet: null };
  }
  const sparseSet = new Set<number>();
  const order = pass.order;
  const dists = pass.distances;
  const scores = pass.scores;
  const minScore = pass.minScore;
  const ranPpr = pass.ranPpr;
  for (let i = 0; i < order.length; i++) {
    if (!ranPpr || dists[i] <= warmupDistance || scores![i] >= minScore) {
      sparseSet.add(order[i]);
    }
  }
  return { denseBits: null, denseLen: 0, sparseSet };
}
