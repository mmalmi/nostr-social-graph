import { UniqueIds, canonicalNodeId } from './UniqueIds.js';
import { canonicalPubKey, NostrEvent } from './utils.js';
import * as Binary from './SocialGraphBinary.js';
import { SocialGraphUtils, type PropagationPolicy } from './SocialGraphUtils.js';
import {
  computePprAdmittedMask,
  DEFAULT_PPR_BFS_WARMUP_DISTANCE,
  DEFAULT_PPR_MIN_RANK_RATIO,
  type PprAdmittedMask,
} from './ranking.js';

export interface ListRevision { id: string; created_at: number; complete: boolean }
export interface GraphListRevision extends ListRevision { pubkey: string; kind: 3 | 10000 }

/** Reverse-index slot storing a single follower/muter inline without allocating a Set. */
export type CompactEdgeEntry = number | Set<number>;

const hexEventIdPattern = /^[0-9a-f]{64}$/;
const hexEventIdAnyCasePattern = /^[0-9a-fA-F]{64}$/;
const MAX_DENSE_DISTANCES = 1_000_000;
const MERGE_YIELD_BUDGET_MS = 12;
const MERGE_INCREMENTAL_DISTANCE_LIMIT = 64;
const MERGE_RECALC_BATCH_SIZE = 16_384;

function isRetractionReportEvent(tags: string[][]): boolean {
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const key = tag[0];
    if (key === 'p' || key === 'e') {
      if (
        (typeof tag[2] === 'string' && tag[2].toLowerCase() === 'unhidden') ||
        (typeof tag[3] === 'string' && tag[3].toLowerCase() === 'unhidden')
      ) {
        return true;
      }
    } else if (key === 'l' || key === 'report') {
      if (typeof tag[1] === 'string' && tag[1].toLowerCase() === 'unhidden') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Dense `Int32Array` distance table that transitions cleanly to a `Map` if a
 * sparse legacy ID arrives, avoiding any key shadowing between dense & sparse.
 */
export class DistanceTable {
  private dense: Int32Array | null;
  private sparse: Map<number, number> | null;
  private count = 0;

  constructor(denseCapacity = 0) {
    if (denseCapacity > 0 && denseCapacity <= MAX_DENSE_DISTANCES) {
      this.dense = new Int32Array(denseCapacity).fill(-1);
      this.sparse = null;
    } else {
      this.dense = null;
      this.sparse = new Map();
    }
  }

  private switchToSparse(): Map<number, number> {
    if (this.sparse) return this.sparse;
    const map = new Map<number, number>();
    const d = this.dense!;
    for (let i = 0; i < d.length; i++) {
      if (d[i] !== -1) map.set(i, d[i]);
    }
    this.dense = null;
    this.sparse = map;
    return map;
  }

  get size(): number {
    return this.dense !== null ? this.count : this.sparse!.size;
  }

  get(id: number): number | undefined {
    const d = this.dense;
    if (d !== null) {
      if (id >= 0 && id < d.length) {
        const val = d[id];
        return val === -1 ? undefined : val;
      }
      return undefined;
    }
    return this.sparse!.get(id);
  }

  has(id: number): boolean {
    const d = this.dense;
    if (d !== null) return id >= 0 && id < d.length && d[id] !== -1;
    return this.sparse!.has(id);
  }

  set(id: number, distance: number): void {
    const d = this.dense;
    if (d !== null) {
      if (id >= 0 && id < d.length) {
        if (d[id] === -1) this.count++;
        d[id] = distance;
        return;
      }
      if (id >= 0 && id < MAX_DENSE_DISTANCES && id < d.length * 2 + 64) {
        const nextLen = Math.min(MAX_DENSE_DISTANCES, Math.max(id + 1, d.length * 2));
        const grown = new Int32Array(nextLen).fill(-1);
        grown.set(d);
        this.dense = grown;
        grown[id] = distance;
        this.count++;
        return;
      }
      this.switchToSparse().set(id, distance);
      return;
    }
    this.sparse!.set(id, distance);
  }

  delete(id: number): boolean {
    const d = this.dense;
    if (d !== null) {
      if (id >= 0 && id < d.length && d[id] !== -1) {
        d[id] = -1;
        this.count--;
        return true;
      }
      return false;
    }
    return this.sparse!.delete(id);
  }

  clear(): void {
    if (this.dense) {
      this.dense.fill(-1);
      this.count = 0;
    } else {
      this.sparse!.clear();
    }
  }

  /** @internal Direct dense backing buffer when dense, else null. */
  get denseArray(): Int32Array | null {
    return this.dense;
  }

  /** @internal Advance dense entry count after direct writes into `denseArray`. */
  addDenseCount(delta: number): void {
    this.count += delta;
  }
}

export function addCompactEdge(
  map: Map<number, CompactEdgeEntry>,
  target: number,
  owner: number,
  materialized: boolean,
): void {
  const cur = map.get(target);
  if (cur === undefined) {
    map.set(target, materialized ? new Set([owner]) : owner);
  } else if (typeof cur === 'number') {
    if (cur !== owner) map.set(target, new Set([cur, owner]));
  } else {
    cur.add(owner);
  }
}

export function removeCompactEdge(
  map: Map<number, CompactEdgeEntry>,
  target: number,
  owner: number,
): void {
  const cur = map.get(target);
  if (cur === undefined) return;
  if (typeof cur === 'number') {
    if (cur === owner) map.delete(target);
  } else {
    cur.delete(owner);
    if (cur.size === 0) map.delete(target);
  }
}

export class SocialGraph {
  private listRevisions = new Map<string, ListRevision>();

  /** Metadata is not a signature proof. Callers must verify events before ingestion. */
  getListRevision(pubkey: string, kind: number): ListRevision | undefined {
    const revision = this.listRevisions.get(`${kind}:${canonicalNodeId(pubkey)}`);
    return revision && {...revision};
  }

  getListRevisions(): GraphListRevision[] {
    const result: GraphListRevision[] = [];
    for (const [key, revision] of this.listRevisions) {
      const split = key.indexOf(':');
      result.push({pubkey: key.slice(split + 1), kind: Number(key.slice(0, split)) as 3 | 10000, ...revision});
    }
    return result;
  }

  private acceptRevision(event: NostrEvent, author: number, previousAt: number | undefined): boolean {
    if (previousAt !== undefined && event.created_at < previousAt) return false;
    const validId = hexEventIdPattern.test(event.id);
    if (previousAt !== undefined && event.created_at === previousAt && !validId) return false;
    const key = `${event.kind}:${this.str(author)}`;
    if (previousAt !== undefined && event.created_at === previousAt) {
      const previous = this.listRevisions.get(key);
      if (previous && (event.id > previous.id || (event.id === previous.id && previous.complete))) return false;
    }
    if (validId) this.listRevisions.set(key, {id: event.id, created_at: event.created_at, complete: true});
    else if (this.listRevisions.size > 0) this.listRevisions.delete(key);
    return true;
  }

  markListIncomplete(pubkey: string, kind: number) {
    const revision = this.listRevisions.get(`${kind}:${canonicalNodeId(pubkey)}`);
    if (revision) revision.complete = false;
  }

  private root: number;
  private recalculatingPromise = null as Promise<void> | null;
  private followDistanceByUser = new DistanceTable(16);
  private usersByFollowDistance = new Map<number, Set<number>>();
  private followedByUser = new Map<number, Set<number>>();
  private followersByUser = new Map<number, CompactEdgeEntry>();
  private followersMaterialized = false;
  private followListCreatedAt = new Map<number, number>();
  private mutedByUser = new Map<number, Set<number>>();
  private userMutedBy = new Map<number, CompactEdgeEntry>();
  private userMutedByMaterialized = false;
  private muteListCreatedAt = new Map<number, number>();
  private reportedByUser = new Map<number, Set<number>>();
  private userReportedBy = new Map<number, CompactEdgeEntry>();
  private userReportedByMaterialized = false;
  private reportEvents = new Map<string, { author: number; targets: number | number[] }>();
  private duplicateReportCounts = new Map<string, number>();
  private deletedReportEvents = new Set<string>();
  private ids = new UniqueIds();
  private recalculationRequested = false;
  private edgeVersion = 0;
  private pprMinRankRatio = DEFAULT_PPR_MIN_RANK_RATIO;
  private pprCache: {
    edgeVersion: number;
    root: number;
    ratio: number;
    mask: PprAdmittedMask | null;
  } | null = null;

  constructor(root: string) {
    this.root = this.id(root);
    this.followDistanceByUser.set(this.root, 0);
    this.usersByFollowDistance.set(0, new Set([this.root]));
  }

  private id(str: string): number {
    return this.ids.id(str);
  }

  /** Lookups must not grow the ID table: feeds query many keys the graph never stores. */
  private known(str: string): number | undefined {
    return this.ids.get(str);
  }

  private str(id: number): string {
    return this.ids.str(id);
  }

  getRoot() {
    return this.str(this.root);
  }

  /**
   * Minimum Personalized PageRank score ratio (normalized against the warmup
   * neighborhood) required for `getFollowDistance` / `getUsersByFollowDistance`
   * admission at distance >= 3 with no hard distance cap.
   * Defaults to `DEFAULT_PPR_MIN_RANK_RATIO` (`1e-9`); set to `0` to expose raw BFS distances.
   */
  getPprMinRankRatio(): number {
    return this.pprMinRankRatio;
  }

  setPprMinRankRatio(ratio: number): void {
    const normalized = Number.isFinite(ratio) && ratio > 0 ? ratio : 0;
    if (this.pprMinRankRatio !== normalized) {
      this.pprMinRankRatio = normalized;
      this.pprCache = null;
    }
  }

  private getPprAdmittedMask(): PprAdmittedMask | null {
    if (this.pprMinRankRatio <= 0) return null;
    const cached = this.pprCache;
    if (
      cached &&
      cached.edgeVersion === this.edgeVersion &&
      cached.root === this.root &&
      cached.ratio === this.pprMinRankRatio
    ) {
      return cached.mask;
    }
    let hasDeep = false;
    for (const [d, users] of this.usersByFollowDistance) {
      if (d > DEFAULT_PPR_BFS_WARMUP_DISTANCE && users.size > 0) {
        hasDeep = true;
        break;
      }
    }
    const mask = hasDeep ? computePprAdmittedMask(this, this.pprMinRankRatio) : null;
    this.pprCache = {
      edgeVersion: this.edgeVersion,
      root: this.root,
      ratio: this.pprMinRankRatio,
      mask,
    };
    return mask;
  }

  private isIdPprAdmitted(id: number, mask: PprAdmittedMask | null): boolean {
    if (mask === null) return true;
    if (mask.denseBits !== null) {
      return id >= 0 && id < mask.denseLen && ((mask.denseBits[id >>> 5] >>> (id & 31)) & 1) === 1;
    }
    return mask.sparseSet !== null && mask.sparseSet.has(id);
  }

  private materializeFollowers(): Map<number, Set<number>> {
    if (!this.followersMaterialized) {
      for (const [k, v] of this.followersByUser) {
        if (typeof v === 'number') this.followersByUser.set(k, new Set([v]));
      }
      this.followersMaterialized = true;
    }
    return this.followersByUser as Map<number, Set<number>>;
  }

  private materializeUserMutedBy(): Map<number, Set<number>> {
    if (!this.userMutedByMaterialized) {
      for (const [k, v] of this.userMutedBy) {
        if (typeof v === 'number') this.userMutedBy.set(k, new Set([v]));
      }
      this.userMutedByMaterialized = true;
    }
    return this.userMutedBy as Map<number, Set<number>>;
  }

  private materializeUserReportedBy(): Map<number, Set<number>> {
    if (!this.userReportedByMaterialized) {
      for (const [k, v] of this.userReportedBy) {
        if (typeof v === 'number') this.userReportedBy.set(k, new Set([v]));
      }
      this.userReportedByMaterialized = true;
    }
    return this.userReportedBy as Map<number, Set<number>>;
  }

  getInternalData() {
    const self = this;
    return {
      listRevisions: this.listRevisions,
      followedByUser: this.followedByUser,
      get followersByUser(): Map<number, Set<number>> {
        return self.materializeFollowers();
      },
      mutedByUser: this.mutedByUser,
      get userMutedBy(): Map<number, Set<number>> {
        return self.materializeUserMutedBy();
      },
      reportedByUser: this.reportedByUser,
      get userReportedBy(): Map<number, Set<number>> {
        return self.materializeUserReportedBy();
      },
      followListCreatedAt: this.followListCreatedAt,
      muteListCreatedAt: this.muteListCreatedAt,
      ids: this.ids,
      str: (id: number) => this.str(id),
    };
  }

  private newDistanceTable(): DistanceTable {
    return new DistanceTable(this.ids.isDense ? Math.max(16, this.ids.denseLength) : 0);
  }

  setRoot(root: string): Promise<void> {
    const rootId = this.id(root);
    if (rootId === this.root) {
      return this.recalculatingPromise ?? Promise.resolve();
    }

    this.root = rootId;
    // Do not expose distances from the previous root while computing the new one.
    const distances = this.newDistanceTable();
    distances.set(rootId, 0);
    this.followDistanceByUser = distances;
    this.usersByFollowDistance = new Map([[0, new Set([rootId])]]);
    return this.recalculateFollowDistances(MERGE_RECALC_BATCH_SIZE);
  }

  /** Advance a BFS frontier up to `limit` queued users, avoiding empty-array allocations on leaves. */
  private stepFollowDistances(
    queue: number[],
    head: number,
    limit: number,
    distances: DistanceTable,
    usersByDistance: Map<number, Set<number>>,
  ): number {
    const followedByUser = this.followedByUser;
    let dense = distances.denseArray;
    let denseLen = dense !== null ? dense.length : 0;
    let denseAdded = 0;
    let lastDistance = -1;
    let bucket: Set<number> | undefined;

    for (; head < limit && head < queue.length; head++) {
      const user = queue[head];
      const followed = followedByUser.get(user);
      if (!followed || !followed.size) continue;
      const userDistance = dense !== null && user >= 0 && user < denseLen
        ? dense[user]
        : distances.get(user)!;
      const distance = userDistance + 1;
      if (distance !== lastDistance) {
        lastDistance = distance;
        bucket = usersByDistance.get(distance);
      }
      if (dense !== null) {
        for (const target of followed) {
          if (dense !== null && target >= 0 && target < denseLen) {
            if (dense[target] !== -1) continue;
            dense[target] = distance;
            denseAdded++;
          } else {
            if (denseAdded) {
              distances.addDenseCount(denseAdded);
              denseAdded = 0;
            }
            if (distances.has(target)) continue;
            distances.set(target, distance);
            dense = distances.denseArray;
            denseLen = dense !== null ? dense.length : 0;
          }
          if (!bucket) usersByDistance.set(distance, bucket = new Set());
          bucket.add(target);
          queue.push(target);
        }
      } else {
        for (const target of followed) {
          if (distances.has(target)) continue;
          distances.set(target, distance);
          if (!bucket) usersByDistance.set(distance, bucket = new Set());
          bucket.add(target);
          queue.push(target);
        }
      }
    }
    if (denseAdded) distances.addDenseCount(denseAdded);
    return head;
  }

  /** Synchronous full-graph BFS for freshly deserialized graphs with no concurrent readers. */
  recalculateFollowDistancesSync(): void {
    const root = this.root;
    const distances = this.newDistanceTable();
    distances.set(root, 0);
    const usersByDistance = new Map<number, Set<number>>([[0, new Set([root])]]);
    const queue = [root];
    this.stepFollowDistances(queue, 0, Infinity, distances, usersByDistance);
    this.followDistanceByUser = distances;
    this.usersByFollowDistance = usersByDistance;
  }

  recalculateFollowDistances(
    batchSize = 1_000,
    logEvery = 100_000,
    logger: (msg: string) => void = () => {}
  ): Promise<void> {
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      return Promise.reject(new RangeError('batchSize must be a positive integer'));
    }
    this.recalculationRequested = true;
    // All callers share one calculation, including any pass needed for updates
    // received while it yields. Start in a microtask to coalesce synchronous bursts.
    this.recalculatingPromise ??= Promise.resolve().then(async () => {
      try {
        do {
          this.recalculationRequested = false;
          const root = this.root;
          const distances = this.newDistanceTable();
          distances.set(root, 0);
          const usersByDistance = new Map<number, Set<number>>([[0, new Set([root])]]);
          const queue = [root];
          let head = 0;
          const start = performance.now();
          logger(`recalculateFollowDistances: start (batchSize=${batchSize})`);

          while (head < queue.length) {
            // Newly discovered users count toward this batch too. A deep graph
            // should not need a separate timer for every degree of separation.
            head = this.stepFollowDistances(queue, head, head + batchSize, distances, usersByDistance);
            if (head > 0 && head % logEvery < batchSize) {
              logger(`recalculateFollowDistances: ${head} processed, ${queue.length - head} remaining`);
            }
            if (head < queue.length) await new Promise(resolve => setTimeout(resolve, 0));
          }
          if (!this.recalculationRequested) {
            this.followDistanceByUser = distances;
            this.usersByFollowDistance = usersByDistance;
          }
          logger(`recalculateFollowDistances: done (${head} users) in ${(performance.now() - start).toFixed(1)}ms`);
        } while (this.recalculationRequested);
      } finally {
        this.recalculatingPromise = null;
      }
    });
    return this.recalculatingPromise;
  }

  handleEvent(evs: NostrEvent | Array<NostrEvent>, allowUnknownAuthors = false, overmuteThreshold = 1): boolean {
    const maxCreatedAt = Math.floor(Date.now() / 1000) + 10 * 60;
    const isList = Array.isArray(evs);
    const count = isList ? evs.length : 1;
    let changed = false;

    for (let i = 0; i < count; i++) {
      const event = isList ? evs[i] : evs;
      if (event.kind !== 3 && event.kind !== 10000 && event.kind !== 1984 && event.kind !== 5) continue;

      const createdAt = event.created_at;
      if (createdAt > maxCreatedAt) {
        console.debug("event.created_at more than 10 minutes in the future", event);
        continue;
      }

      if (event.kind === 5) {
        if (this.handleDeletion(event, allowUnknownAuthors)) changed = true;
        continue;
      }

      let author: number;
      if (!allowUnknownAuthors) {
        const known = this.known(event.pubkey);
        if (known === undefined || !this.followDistanceByUser.has(known)) continue;
        author = known;
      } else {
        author = this.id(event.pubkey);
      }

      if (SocialGraphUtils.isOvermutedById(this, author, overmuteThreshold)) {
        continue;
      }

      if (event.kind === 3) {
        if (this.handleFollowList(event, author, createdAt)) changed = true;
      } else if (event.kind === 10000) {
        if (this.handleMuteList(event, author, createdAt)) changed = true;
      } else {
        if (this.handleReport(event, author)) changed = true;
      }
    }

    return changed;
  }

  private parsePubkeyTags(tags: string[][], author: number): Set<number> {
    const targets = new Set<number>();
    const ids = this.ids;
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (tag[0] === 'p') {
        const pk = canonicalPubKey(tag[1]);
        if (pk !== null) {
          const target = ids.idCanonical(pk);
          if (target !== author) targets.add(target);
        }
      }
    }
    return targets;
  }

  private handleFollowList(event: NostrEvent, author: number, createdAt: number): boolean {
    if (!this.acceptRevision(event, author, this.followListCreatedAt.get(author))) {
      return false;
    }
    this.followListCreatedAt.set(author, createdAt);

    const followedInEvent = this.parsePubkeyTags(event.tags, author);
    const currentlyFollowed = this.followedByUser.get(author);
    const followersByUser = this.followersByUser;
    const materialized = this.followersMaterialized;
    const distances = this.followDistanceByUser;

    if (currentlyFollowed) {
      let mutated = false;
      const authorDistance = distances.get(author);
      for (const user of currentlyFollowed) {
        if (!followedInEvent.has(user)) {
          currentlyFollowed.delete(user);
          removeCompactEdge(followersByUser, user, author);
          mutated = true;
          if (authorDistance !== undefined) {
            const targetDistance = distances.get(user);
            if (targetDistance && authorDistance === targetDistance - 1) {
              this.raiseDistance(user);
            }
          }
        }
      }
      const nextAuthorDistance = distances.get(author);
      const nextDistance = nextAuthorDistance !== undefined ? nextAuthorDistance + 1 : -1;
      for (const user of followedInEvent) {
        if (!currentlyFollowed.has(user)) {
          currentlyFollowed.add(user);
          addCompactEdge(followersByUser, user, author, materialized);
          mutated = true;
          if (nextDistance !== -1) {
            const cur = distances.get(user);
            if (cur === undefined || cur > nextDistance) {
              this.lowerDistance(user, nextDistance);
            }
          }
        }
      }
      if (currentlyFollowed.size === 0) this.followedByUser.delete(author);
      if (mutated) {
        this.edgeVersion++;
        if (this.recalculatingPromise) this.recalculationRequested = true;
      }
    } else if (followedInEvent.size > 0) {
      this.followedByUser.set(author, followedInEvent);
      this.edgeVersion++;
      if (this.recalculatingPromise) this.recalculationRequested = true;
      const authorDistance = distances.get(author);
      if (authorDistance !== undefined) {
        const nextDistance = authorDistance + 1;
        for (const user of followedInEvent) {
          addCompactEdge(followersByUser, user, author, materialized);
          const cur = distances.get(user);
          if (cur === undefined || cur > nextDistance) {
            this.lowerDistance(user, nextDistance);
          }
        }
      } else {
        for (const user of followedInEvent) {
          addCompactEdge(followersByUser, user, author, materialized);
        }
      }
    }

    return true;
  }

  private handleMuteList(event: NostrEvent, author: number, createdAt: number): boolean {
    if (!this.acceptRevision(event, author, this.muteListCreatedAt.get(author))) {
      return false;
    }
    this.muteListCreatedAt.set(author, createdAt);
    this.edgeVersion++;

    const mutedInEvent = this.parsePubkeyTags(event.tags, author);
    let currentlyMuted = this.mutedByUser.get(author);

    if (currentlyMuted) {
      for (const user of currentlyMuted) {
        if (!mutedInEvent.has(user)) {
          currentlyMuted.delete(user);
          removeCompactEdge(this.userMutedBy, user, author);
        }
      }
      if (currentlyMuted.size === 0) {
        this.mutedByUser.delete(author);
        currentlyMuted = undefined;
      }
    }

    if (mutedInEvent.size) {
      if (!currentlyMuted) {
        this.mutedByUser.set(author, mutedInEvent);
        for (const user of mutedInEvent) {
          addCompactEdge(this.userMutedBy, user, author, this.userMutedByMaterialized);
        }
      } else {
        for (const user of mutedInEvent) {
          if (currentlyMuted.has(user)) continue;
          currentlyMuted.add(user);
          addCompactEdge(this.userMutedBy, user, author, this.userMutedByMaterialized);
        }
      }
    }

    return true;
  }

  private handleReport(event: NostrEvent, author: number): boolean {
    if (isRetractionReportEvent(event.tags)) return false;
    const eventId = hexEventIdAnyCasePattern.test(event.id) ? event.id.toLowerCase() : null;
    if (eventId !== null) {
      if (this.deletedReportEvents.has(`${author}:${eventId}`) || this.reportEvents.has(eventId)) {
        return false;
      }
    }
    const targets = this.parsePubkeyTags(event.tags, author);
    if (targets.size === 0) return false;

    const targetList = Array.from(targets);
    if (eventId !== null) {
      this.reportEvents.set(eventId, {
        author,
        targets: targetList.length === 1 ? targetList[0] : targetList,
      });
    }

    let reported = this.reportedByUser.get(author);
    if (!reported) this.reportedByUser.set(author, reported = new Set());
    let mutated = false;
    for (let i = 0; i < targetList.length; i++) {
      const target = targetList[i];
      if (!reported.has(target)) {
        reported.add(target);
        addCompactEdge(this.userReportedBy, target, author, this.userReportedByMaterialized);
        mutated = true;
      } else if (eventId !== null) {
        const dupKey = `${author}:${target}`;
        this.duplicateReportCounts.set(dupKey, (this.duplicateReportCounts.get(dupKey) ?? 1) + 1);
      }
    }
    if (mutated) this.edgeVersion++;
    return mutated || eventId !== null;
  }

  private handleDeletion(event: NostrEvent, allowUnknownAuthors: boolean): boolean {
    const hasK1984 = event.tags.some(t => t[0] === 'k' && t[1] === '1984');
    let author = this.known(event.pubkey);
    if (author === undefined) {
      if (hasK1984 && allowUnknownAuthors) {
        author = this.id(event.pubkey);
      } else {
        return false;
      }
    }

    let changed = false;
    for (let i = 0; i < event.tags.length; i++) {
      const tag = event.tags[i];
      if (tag[0] !== 'e' || typeof tag[1] !== 'string' || !hexEventIdAnyCasePattern.test(tag[1])) continue;
      const eid = tag[1].toLowerCase();
      const stored = this.reportEvents.get(eid);
      if (stored && stored.author === author) {
        this.reportEvents.delete(eid);
        this.deletedReportEvents.add(`${author}:${eid}`);
        const targets = typeof stored.targets === 'number' ? [stored.targets] : stored.targets;
        for (let j = 0; j < targets.length; j++) {
          const target = targets[j];
          const dupKey = `${author}:${target}`;
          const dup = this.duplicateReportCounts.get(dupKey);
          if (dup !== undefined) {
            if (dup > 2) this.duplicateReportCounts.set(dupKey, dup - 1);
            else this.duplicateReportCounts.delete(dupKey);
            continue;
          }
          const reported = this.reportedByUser.get(author);
          if (reported?.delete(target)) {
            if (reported.size === 0) this.reportedByUser.delete(author);
            removeCompactEdge(this.userReportedBy, target, author);
            this.edgeVersion++;
            changed = true;
          }
        }
      } else if (hasK1984) {
        this.deletedReportEvents.add(`${author}:${eid}`);
      }
    }
    return changed;
  }

  isFollowing(follower: string, followedUser: string): boolean {
    const followedUserId = this.known(followedUser);
    const followerId = this.known(follower);
    if (followedUserId === undefined || followerId === undefined) return false;
    return !!this.followedByUser.get(followerId)?.has(followedUserId);
  }

  isMuting(muter: string, mutedUser: string): boolean {
    const mutedUserId = this.known(mutedUser);
    const muterId = this.known(muter);
    if (mutedUserId === undefined || muterId === undefined) return false;
    return !!this.mutedByUser.get(muterId)?.has(mutedUserId);
  }

  /** Whether `reporter` has a stored NIP-56 (`kind 1984`) report against `target`. */
  isReporting(reporter: string, target: string): boolean {
    const targetId = this.known(target);
    const reporterId = this.known(reporter);
    if (targetId === undefined || reporterId === undefined) return false;
    return !!this.reportedByUser.get(reporterId)?.has(targetId);
  }

  /** Whether `reporter` has an active NIP-56 report against `target` (not negated by following `target`). */
  isActivelyReporting(reporter: string, target: string): boolean {
    const targetId = this.known(target);
    const reporterId = this.known(reporter);
    if (targetId === undefined || reporterId === undefined) return false;
    return (
      !!this.reportedByUser.get(reporterId)?.has(targetId) &&
      !this.followedByUser.get(reporterId)?.has(targetId)
    );
  }

  getReportedByUser(user: string): Set<string> {
    return this.strings(this.reportedByUser, user);
  }

  getUserReportedBy(address: string): Set<string> {
    return this.stringsCompact(this.userReportedBy, address);
  }

  getUserActivelyReportedBy(address: string): Set<string> {
    const set = new Set<string>();
    const targetId = this.known(address);
    if (targetId === undefined) return set;
    const reporters = this.userReportedBy.get(targetId);
    if (reporters === undefined) return set;
    if (typeof reporters === 'number') {
      if (!this.followedByUser.get(reporters)?.has(targetId)) set.add(this.str(reporters));
    } else {
      for (const reporter of reporters) {
        if (!this.followedByUser.get(reporter)?.has(targetId)) set.add(this.str(reporter));
      }
    }
    return set;
  }

  reportCount(): number {
    let reports = 0;
    for (const reportedSet of this.reportedByUser.values()) reports += reportedSet.size;
    return reports;
  }

  /**
   * Whether muters (plus active kind 1984 reporters not following the user)
   * outweigh followers (`muters * threshold > followers`) among the closest
   * users who do either. A user muted/actively reported by the root always is.
   */
  isOvermuted(user: string, threshold = 1): boolean {
    return SocialGraphUtils.isOvermuted(this, user, threshold);
  }

  isBadNeighborhoodBridge(user: string, policy?: PropagationPolicy): boolean {
    return SocialGraphUtils.isBadNeighborhoodBridge(this, user, policy);
  }

  getNonPropagatingBridges(policy?: PropagationPolicy): Set<string> {
    return SocialGraphUtils.getNonPropagatingBridges(this, policy);
  }

  getNonOvermutedUsersInDistanceOrder(
    maxDistance?: number,
    policy?: PropagationPolicy,
    extraNonPropagating?: Iterable<string>,
  ): string[] {
    return SocialGraphUtils.getNonOvermutedUsersInDistanceOrder(
      this,
      maxDistance,
      policy,
      extraNonPropagating,
    );
  }

  /** Raw breadth-first follow distance without Personalized PageRank admission gating. */
  getRawFollowDistance(user: string): number {
    const id = this.known(user);
    const distance = id === undefined ? undefined : this.followDistanceByUser.get(id);
    return distance === undefined ? 1000 : distance;
  }

  /**
   * Follow distance from root, enforcing lazy Personalized PageRank admission
   * (`pprMinRankRatio`, default `1e-9` normalized against the warmup neighborhood)
   * for hops >= 3 without imposing a hard distance cap, so organic deep paths stay
   * visible while diluted Sybil/airdrop swarms are rejected. Hops 0–2 always use the
   * O(1) BFS fast path. Call `setPprMinRankRatio(0)` or `getRawFollowDistance` to
   * read raw BFS distances.
   */
  getFollowDistance(user: string): number {
    const id = this.known(user);
    const distance = id === undefined ? undefined : this.followDistanceByUser.get(id);
    if (distance === undefined) return 1000;
    if (distance <= DEFAULT_PPR_BFS_WARMUP_DISTANCE || this.pprMinRankRatio <= 0) {
      return distance;
    }
    return this.isIdPprAdmitted(id!, this.getPprAdmittedMask()) ? distance : 1000;
  }

  /** Keeps the distance map and its per-distance buckets in step. */
  private setDistance(user: number, distance: number | undefined) {
    const old = this.followDistanceByUser.get(user);
    if (old === distance) return;
    if (old !== undefined) {
      const bucket = this.usersByFollowDistance.get(old);
      if (bucket?.delete(user) && !bucket.size) this.usersByFollowDistance.delete(old);
    }
    if (distance === undefined) {
      this.followDistanceByUser.delete(user);
      return;
    }
    this.followDistanceByUser.set(user, distance);
    let bucket = this.usersByFollowDistance.get(distance);
    if (!bucket) this.usersByFollowDistance.set(distance, bucket = new Set());
    bucket.add(user);
  }

  /** Bring `user` to `distance` if that is closer, then everyone reached through them. */
  private lowerDistance(user: number, distance: number) {
    const current = this.followDistanceByUser.get(user);
    if (current !== undefined && current <= distance) return;
    this.setDistance(user, distance);
    const queue = [user];
    for (let head = 0; head < queue.length; head++) {
      const id = queue[head];
      const followed = this.followedByUser.get(id);
      if (!followed || !followed.size) continue;
      const next = this.followDistanceByUser.get(id)! + 1;
      for (const target of followed) {
        const known = this.followDistanceByUser.get(target);
        if (known === undefined || known > next) {
          this.setDistance(target, next);
          queue.push(target);
        }
      }
    }
  }

  /**
   * `user` lost a follower on a shortest path. Users whose every shortest path
   * ran through that edge move farther away or become unreachable.
   */
  private raiseDistance(user: number) {
    const distances = this.followDistanceByUser;
    const orphaned = new Set<number>();
    const hasCloserFollower = (id: number) => {
      const followers = this.followersByUser.get(id);
      if (followers === undefined) return false;
      const closer = distances.get(id)! - 1;
      if (typeof followers === 'number') {
        return distances.get(followers) === closer && !orphaned.has(followers);
      }
      for (const follower of followers) {
        if (distances.get(follower) === closer && !orphaned.has(follower)) return true;
      }
      return false;
    };
    if (hasCloserFollower(user)) return;
    orphaned.add(user);
    // Sets iterate in insertion order, including additions: closest users first.
    for (const id of orphaned) {
      const followed = this.followedByUser.get(id);
      if (!followed) continue;
      const next = distances.get(id)! + 1;
      for (const target of followed) {
        if (distances.get(target) === next && !orphaned.has(target) && !hasCloserFollower(target)) {
          orphaned.add(target);
        }
      }
    }
    for (const id of orphaned) this.setDistance(id, undefined);
    // Reattach through the nearest follower that is still reachable.
    for (const id of orphaned) {
      const followers = this.followersByUser.get(id);
      if (followers === undefined) continue;
      let nearest = Infinity;
      if (typeof followers === 'number') {
        const distance = distances.get(followers);
        if (distance !== undefined) nearest = distance;
      } else {
        for (const follower of followers) {
          const distance = distances.get(follower);
          if (distance !== undefined && distance < nearest) nearest = distance;
        }
      }
      if (nearest !== Infinity) this.lowerDistance(id, nearest + 1);
    }
  }

  private privateAddFollower(followedUser: number, follower: number) {
    if (typeof followedUser !== 'number' || typeof follower !== 'number') {
      throw new Error('Invalid user id');
    }

    let followed = this.followedByUser.get(follower);
    if (!followed) this.followedByUser.set(follower, followed = new Set());
    if (!followed.has(followedUser)) {
      followed.add(followedUser);
      this.edgeVersion++;
      if (this.recalculatingPromise) this.recalculationRequested = true;
    }

    // Maintain reverse index
    addCompactEdge(this.followersByUser, followedUser, follower, this.followersMaterialized);

    // A new edge can only shorten paths, and only from a reachable follower.
    const followerDistance = this.followDistanceByUser.get(follower);
    if (followerDistance !== undefined) this.lowerDistance(followedUser, followerDistance + 1);
  }

  addFollower(follower: string, followedUser: string) {
    this.markListIncomplete(follower, 3);
    this.privateAddFollower(this.id(followedUser), this.id(follower));
  }

  removeFollower(follower: string, followedUser: string) {
    this.markListIncomplete(follower, 3);
    this.privateRemoveFollower(this.id(followedUser), this.id(follower));
  }

  private privateRemoveFollower(unfollowedUser: number, follower: number) {
    const followed = this.followedByUser.get(follower);
    if (!followed?.delete(unfollowedUser)) return;
    if (followed.size === 0) this.followedByUser.delete(follower);
    this.edgeVersion++;
    if (this.recalculatingPromise) this.recalculationRequested = true;

    // Maintain reverse index
    removeCompactEdge(this.followersByUser, unfollowedUser, follower);

    // Only the loss of a shortest path can change distances.
    const distance = this.followDistanceByUser.get(unfollowedUser);
    if (distance && this.followDistanceByUser.get(follower) === distance - 1) {
      this.raiseDistance(unfollowedUser);
    }
  }

  followerCount(address: string) {
    const id = this.known(address);
    if (id === undefined) return 0;
    const followers = this.followersByUser.get(id);
    if (followers === undefined) return 0;
    return typeof followers === 'number' ? 1 : followers.size;
  }

  followedByFriendsCount(address: string) {
    const id = this.known(address);
    const followers = id === undefined ? undefined : this.followersByUser.get(id);
    const rootFollows = this.followedByUser.get(this.root);
    if (followers === undefined || !rootFollows) return 0;
    if (typeof followers === 'number') return rootFollows.has(followers) ? 1 : 0;
    let count = 0;
    for (const follower of followers) {
      if (rootFollows.has(follower)) count++;
    }
    return count;
  }

  mutedByFriendsCount(address: string) {
    const id = this.known(address);
    const muters = id === undefined ? undefined : this.userMutedBy.get(id);
    const rootFollows = this.followedByUser.get(this.root);
    if (muters === undefined || !rootFollows) return 0;
    if (typeof muters === 'number') return rootFollows.has(muters) ? 1 : 0;
    let count = 0;
    for (const muter of muters) {
      if (rootFollows.has(muter)) count++;
    }
    return count;
  }

  size() {
    let follows = 0;
    let mutes = 0;
    const sizeByDistance: { [distance: number]: number } = {};

    for (const followedSet of this.followedByUser.values()) follows += followedSet.size;
    for (const mutedSet of this.mutedByUser.values()) mutes += mutedSet.size;
    for (const [distance, users] of this.usersByFollowDistance.entries()) {
      sizeByDistance[distance] = users.size;
    }

    // If follow distances haven't been calculated (e.g. when we deliberately
    // skip them for memory reasons), fall back to counting the unique IDs we
    // know about.
    const usersCount = this.followDistanceByUser.size || this.ids.size;

    return {
      users: usersCount,
      follows,
      mutes,
      sizeByDistance,
    };
  }

  followedByFriends(address: string) {
    const set = new Set<string>();
    const id = this.known(address);
    const followers = id === undefined ? undefined : this.followersByUser.get(id);
    const rootFollows = this.followedByUser.get(this.root);
    if (followers !== undefined && rootFollows) {
      if (typeof followers === 'number') {
        if (rootFollows.has(followers)) set.add(this.str(followers));
      } else {
        for (const follower of followers) {
          if (rootFollows.has(follower)) set.add(this.str(follower));
        }
      }
    }
    return set;
  }

  getFollowedByUser(user: string, includeSelf = false): Set<string> {
    const set = this.strings(this.followedByUser, user);
    if (includeSelf) set.add(user);
    return set;
  }

  getFollowersByUser(address: string): Set<string> {
    return this.stringsCompact(this.followersByUser, address);
  }

  /** Public keys related to `user` in one of the forward edge maps. */
  private strings(edges: Map<number, Set<number>>, user: string): Set<string> {
    const set = new Set<string>();
    const id = this.known(user);
    const related = id === undefined ? undefined : edges.get(id);
    if (related) {
      for (const other of related) set.add(this.str(other));
    }
    return set;
  }

  /** Public keys related to `user` in a compact reverse edge map. */
  private stringsCompact(edges: Map<number, CompactEdgeEntry>, user: string): Set<string> {
    const set = new Set<string>();
    const id = this.known(user);
    const related = id === undefined ? undefined : edges.get(id);
    if (related !== undefined) {
      if (typeof related === 'number') set.add(this.str(related));
      else for (const other of related) set.add(this.str(other));
    }
    return set;
  }

  getUsersByFollowDistance(distance: number): Set<string> {
    const result = new Set<string>();
    const users = this.usersByFollowDistance.get(distance);
    if (!users || users.size === 0) return result;
    if (distance <= DEFAULT_PPR_BFS_WARMUP_DISTANCE || this.pprMinRankRatio <= 0) {
      for (const user of users) result.add(this.str(user));
      return result;
    }
    const mask = this.getPprAdmittedMask();
    for (const user of users) {
      if (this.isIdPprAdmitted(user, mask)) result.add(this.str(user));
    }
    return result;
  }

  getFollowListCreatedAt(user: string) {
    const id = this.known(user);
    return id === undefined ? undefined : this.followListCreatedAt.get(id);
  }

  getMuteListCreatedAt(user: string) {
    const id = this.known(user);
    return id === undefined ? undefined : this.muteListCreatedAt.get(id);
  }

  private rebuildReverseMapSync(
    forwardMap: Map<number, Set<number>>,
    reverseMap: Map<number, CompactEdgeEntry>,
    materialized: boolean,
  ): void {
    const ids = this.ids;
    if (ids.isDense) {
      const n = ids.denseLength;
      const deg = new Int32Array(n);
      let hasOutOfRange = false;
      for (const targets of forwardMap.values()) {
        for (const target of targets) {
          if (target >= 0 && target < n) deg[target]++;
          else hasOutOfRange = true;
        }
      }
      if (!hasOutOfRange) {
        const buckets: (number | number[] | undefined)[] = new Array(n);
        for (let i = 0; i < n; i++) {
          if (deg[i] > 1) buckets[i] = [];
        }
        for (const [owner, targets] of forwardMap) {
          for (const target of targets) {
            const b = buckets[target];
            if (b === undefined) buckets[target] = owner;
            else (b as number[]).push(owner);
          }
        }
        reverseMap.clear();
        for (let i = 0; i < n; i++) {
          const b = buckets[i];
          if (b === undefined) continue;
          if (typeof b === 'number') {
            reverseMap.set(i, materialized ? new Set([b]) : b);
          } else {
            reverseMap.set(i, new Set(b));
          }
        }
        return;
      }
    }

    reverseMap.clear();
    const sparseBuckets = new Map<number, number | number[]>();
    for (const [owner, targets] of forwardMap) {
      for (const target of targets) {
        const cur = sparseBuckets.get(target);
        if (cur === undefined) sparseBuckets.set(target, owner);
        else if (typeof cur === 'number') {
          if (cur !== owner) sparseBuckets.set(target, [cur, owner]);
        } else {
          cur.push(owner);
        }
      }
    }
    for (const [target, b] of sparseBuckets) {
      if (typeof b === 'number') {
        reverseMap.set(target, materialized ? new Set([b]) : b);
      } else {
        reverseMap.set(target, new Set(b));
      }
    }
  }

  private async rebuildReverseMap(
    forwardMap: Map<number, Set<number>>,
    reverseMap: Map<number, CompactEdgeEntry>,
    getMaterialized: () => boolean,
    onYield: () => void,
  ): Promise<void> {
    const startVersion = this.edgeVersion;
    const ids = this.ids;
    const materialized = getMaterialized();
    reverseMap.clear();
    if (ids.isDense) {
      const n = ids.denseLength;
      const deg = new Int32Array(n);
      let hasOutOfRange = false;
      let sliceStart = performance.now();
      let steps = 0;

      for (const targets of forwardMap.values()) {
        for (const target of targets) {
          if (target >= 0 && target < n) deg[target]++;
          else hasOutOfRange = true;
        }
        if ((++steps & 1023) === 0 && performance.now() - sliceStart >= MERGE_YIELD_BUDGET_MS) {
          onYield();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (this.edgeVersion !== startVersion) {
            this.rebuildReverseMapSync(forwardMap, reverseMap, getMaterialized());
            return;
          }
          sliceStart = performance.now();
        }
      }

      if (hasOutOfRange) {
        this.rebuildReverseMapSync(forwardMap, reverseMap, getMaterialized());
        return;
      }

      const buckets: (number | number[] | undefined)[] = new Array(n);
      for (let i = 0; i < n; i++) {
        if (deg[i] > 1) buckets[i] = [];
      }

      steps = 0;
      for (const [owner, targets] of forwardMap) {
        for (const target of targets) {
          const b = buckets[target];
          if (b === undefined) buckets[target] = owner;
          else (b as number[]).push(owner);
        }
        if ((++steps & 1023) === 0 && performance.now() - sliceStart >= MERGE_YIELD_BUDGET_MS) {
          onYield();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (this.edgeVersion !== startVersion) {
            this.rebuildReverseMapSync(forwardMap, reverseMap, getMaterialized());
            return;
          }
          sliceStart = performance.now();
        }
      }

      let mat = getMaterialized();
      for (let i = 0; i < n; i++) {
        const b = buckets[i];
        if (b !== undefined) {
          if (typeof b === 'number') {
            reverseMap.set(i, mat ? new Set([b]) : b);
          } else {
            reverseMap.set(i, new Set(b));
          }
          buckets[i] = undefined;
        }
        if ((i & 2047) === 2047 && performance.now() - sliceStart >= MERGE_YIELD_BUDGET_MS) {
          onYield();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (this.edgeVersion !== startVersion) {
            this.rebuildReverseMapSync(forwardMap, reverseMap, getMaterialized());
            return;
          }
          mat = getMaterialized();
          sliceStart = performance.now();
        }
      }
      return;
    }

    this.rebuildReverseMapSync(forwardMap, reverseMap, materialized);
  }

  async merge(other: SocialGraph): Promise<void> {
    if (other === this) {
      if (this.recalculatingPromise) await this.recalculatingPromise;
      return;
    }
    if (
      other.followedByUser.size === 0 &&
      other.followListCreatedAt.size === 0 &&
      other.mutedByUser.size === 0 &&
      other.muteListCreatedAt.size === 0
    ) {
      if (this.recalculatingPromise) await this.recalculatingPromise;
      else if (this.followDistanceByUser.get(this.root) !== 0) {
        await this.recalculateFollowDistances(MERGE_RECALC_BATCH_SIZE);
      }
      return;
    }

    const initialRoot = this.root;
    const ourIds = this.ids;
    const otherIds = other.ids;
    const otherDenseStrings = otherIds.denseStrings;
    const idMap = otherDenseStrings !== null ? new Int32Array(otherDenseStrings.length).fill(-1) : null;
    const sparseIdMap = idMap === null ? new Map<number, number>() : null;
    const otherListRevisions = other.listRevisions;
    const ourListRevisions = this.listRevisions;
    const hasOtherRevisions = otherListRevisions.size > 0;

    let seenMark: Int32Array | null = null;
    let seenStamp = 0;
    const addedBuf: number[] = [];

    let followEdgesChanged = false;
    let yielded = false;
    let incrementalDistancesOk =
      this.recalculatingPromise === null &&
      this.followDistanceByUser.get(initialRoot) === 0;
    const removedFollowTargets: number[] = [];
    const addedFollowFollowers: number[] = [];
    const addedFollowTargets: number[] = [];

    const getOtherStr = (theirId: number): string => {
      if (otherDenseStrings !== null) {
        const s = otherDenseStrings[theirId];
        if (s !== undefined) return s;
        throw new Error('pub: invalid id ' + theirId);
      }
      return otherIds.str(theirId);
    };

    const mapOrCreateId = (theirId: number): number => {
      if (idMap !== null && theirId >= 0 && theirId < idMap.length) {
        let ourId = idMap[theirId];
        if (ourId !== -1) return ourId;
        ourId = ourIds.idCanonical(getOtherStr(theirId));
        idMap[theirId] = ourId;
        return ourId;
      }
      if (sparseIdMap !== null) {
        let ourId = sparseIdMap.get(theirId);
        if (ourId !== undefined) return ourId;
        ourId = ourIds.idCanonical(getOtherStr(theirId));
        sparseIdMap.set(theirId, ourId);
        return ourId;
      }
      return ourIds.idCanonical(getOtherStr(theirId));
    };

    const mapKnownId = (theirId: number): number | undefined => {
      if (idMap !== null && theirId >= 0 && theirId < idMap.length) {
        const cached = idMap[theirId];
        if (cached !== -1) return cached;
        const ourId = ourIds.getCanonical(getOtherStr(theirId));
        if (ourId !== undefined) idMap[theirId] = ourId;
        return ourId;
      }
      if (sparseIdMap !== null) {
        const cached = sparseIdMap.get(theirId);
        if (cached !== undefined) return cached;
        const ourId = ourIds.getCanonical(getOtherStr(theirId));
        if (ourId !== undefined) sparseIdMap.set(theirId, ourId);
        return ourId;
      }
      return ourIds.getCanonical(getOtherStr(theirId));
    };

    const nextStamp = (minLen: number): Int32Array => {
      if (seenMark === null || seenMark.length < minLen) {
        let nextLen = seenMark === null ? 1024 : seenMark.length;
        while (nextLen < minLen) nextLen *= 2;
        seenMark = new Int32Array(nextLen);
        seenStamp = 1;
        return seenMark;
      }
      if (++seenStamp === 0x7fffffff) {
        seenMark.fill(0);
        seenStamp = 1;
      }
      return seenMark;
    };

    const mergeKind = async (
      isFollow: boolean,
      ourCreatedAtMap: Map<number, number>,
      theirCreatedAtMap: Map<number, number>,
      ourUserMap: Map<number, Set<number>>,
      theirUserMap: Map<number, Set<number>>,
      ourReverseMap: Map<number, CompactEdgeEntry>,
      getMaterialized: () => boolean,
    ): Promise<void> => {
      if (theirUserMap.size === 0 && theirCreatedAtMap.size === 0) return;

      const kindPrefix = isFollow ? '3:' : '10000:';
      let deferReverse = false;
      if (ourReverseMap.size === 0 && ourUserMap.size === 0 && theirUserMap.size >= 64) {
        let sampleEdges = 0;
        for (const s of theirUserMap.values()) {
          sampleEdges += s.size;
          if (sampleEdges >= 1024) {
            deferReverse = true;
            break;
          }
        }
      }

      const totalAuthorsEstimate = Math.max(theirUserMap.size, theirCreatedAtMap.size);
      let existingEdgesEstimate = -1;
      let reverseOps = 0;
      let processedAuthors = 0;
      let authorsSinceYield = 0;
      let edgesSinceYield = 0;
      let sliceStart = performance.now();

      const processEntry = (
        theirUserId: number,
        theirCreatedAt: number | undefined,
        theirUsers: Set<number> | undefined,
      ): void => {
        processedAuthors++;
        let userId = mapKnownId(theirUserId);
        let isNewUser = false;

        if (userId !== undefined) {
          const ourCreatedAt = ourCreatedAtMap.get(userId);
          if (ourCreatedAt !== undefined) {
            if (theirCreatedAt === undefined || theirCreatedAt < ourCreatedAt) return;
            if (theirCreatedAt === ourCreatedAt) {
              if (!hasOtherRevisions) return;
              const key = kindPrefix + getOtherStr(theirUserId);
              const incoming = otherListRevisions.get(key);
              if (!incoming || !incoming.complete) return;
              const current = ourListRevisions.get(key);
              if (current && (incoming.id > current.id || (incoming.id === current.id && current.complete))) return;
              ourListRevisions.set(key, { id: incoming.id, created_at: incoming.created_at, complete: incoming.complete });
            } else if (hasOtherRevisions) {
              const key = kindPrefix + getOtherStr(theirUserId);
              const incoming = otherListRevisions.get(key);
              if (incoming?.complete === false) return;
              if (incoming) ourListRevisions.set(key, { id: incoming.id, created_at: incoming.created_at, complete: incoming.complete });
              else if (ourListRevisions.size > 0) ourListRevisions.delete(key);
            } else if (ourListRevisions.size > 0) {
              ourListRevisions.delete(kindPrefix + getOtherStr(theirUserId));
            }
          } else if (hasOtherRevisions) {
            const key = kindPrefix + getOtherStr(theirUserId);
            const incoming = otherListRevisions.get(key);
            if (incoming?.complete === false && ourUserMap.has(userId)) return;
            if (incoming) ourListRevisions.set(key, { id: incoming.id, created_at: incoming.created_at, complete: incoming.complete });
            else if (ourListRevisions.size > 0) ourListRevisions.delete(key);
          } else if (ourListRevisions.size > 0) {
            ourListRevisions.delete(kindPrefix + getOtherStr(theirUserId));
          }
        } else {
          isNewUser = true;
          userId = mapOrCreateId(theirUserId);
          if (hasOtherRevisions) {
            const key = kindPrefix + getOtherStr(theirUserId);
            const incoming = otherListRevisions.get(key);
            if (incoming) ourListRevisions.set(key, { id: incoming.id, created_at: incoming.created_at, complete: incoming.complete });
            else if (ourListRevisions.size > 0) ourListRevisions.delete(key);
          } else if (ourListRevisions.size > 0) {
            ourListRevisions.delete(kindPrefix + getOtherStr(theirUserId));
          }
        }

        const oldUsers = isNewUser ? undefined : ourUserMap.get(userId);
        const incomingCount = theirUsers ? theirUsers.size : 0;
        edgesSinceYield += incomingCount;

        if (incomingCount === 0) {
          if (oldUsers && oldUsers.size > 0) {
            edgesSinceYield += oldUsers.size;
            if (isFollow) {
              followEdgesChanged = true;
              if (incrementalDistancesOk) {
                const fd = this.followDistanceByUser.get(userId);
                if (fd !== undefined) {
                  for (const oldTarget of oldUsers) {
                    const td = this.followDistanceByUser.get(oldTarget);
                    if (td !== undefined && td > 0 && fd === td - 1) {
                      removedFollowTargets.push(oldTarget);
                      if (removedFollowTargets.length + addedFollowTargets.length > MERGE_INCREMENTAL_DISTANCE_LIMIT) {
                        incrementalDistancesOk = false;
                        break;
                      }
                    }
                  }
                }
              }
            }
            if (!deferReverse) {
              for (const oldTarget of oldUsers) {
                removeCompactEdge(ourReverseMap, oldTarget, userId);
              }
              reverseOps += oldUsers.size;
            }
            ourUserMap.delete(userId);
          } else if (oldUsers) {
            ourUserMap.delete(userId);
          }
        } else if (!oldUsers || oldUsers.size === 0) {
          const newUsers = new Set<number>();
          if (deferReverse) {
            for (const theirTarget of theirUsers!) {
              newUsers.add(mapOrCreateId(theirTarget));
            }
          } else {
            const materialized = getMaterialized();
            for (const theirTarget of theirUsers!) {
              const ourTarget = mapOrCreateId(theirTarget);
              newUsers.add(ourTarget);
              addCompactEdge(ourReverseMap, ourTarget, userId, materialized);
            }
            reverseOps += newUsers.size;
          }
          ourUserMap.set(userId, newUsers);
          if (isFollow) {
            followEdgesChanged = true;
            if (incrementalDistancesOk) {
              if (removedFollowTargets.length + addedFollowTargets.length + newUsers.size > MERGE_INCREMENTAL_DISTANCE_LIMIT) {
                incrementalDistancesOk = false;
              } else {
                for (const ourTarget of newUsers) {
                  addedFollowFollowers.push(userId);
                  addedFollowTargets.push(ourTarget);
                }
              }
            }
          }
        } else if (deferReverse) {
          const newUsers = new Set<number>();
          for (const theirTarget of theirUsers!) {
            newUsers.add(mapOrCreateId(theirTarget));
          }
          ourUserMap.set(userId, newUsers);
          if (isFollow) {
            followEdgesChanged = true;
            incrementalDistancesOk = false;
          }
        } else {
          // Existing author + incremental reverse index update.
          addedBuf.length = 0;
          let kept = 0;
          const oldSize = oldUsers.size;
          const maxPossibleId = ourIds.isDense ? ourIds.denseLength + incomingCount : 0;
          const mark = maxPossibleId > 0 && maxPossibleId <= MAX_DENSE_DISTANCES ? nextStamp(maxPossibleId) : null;
          const stamp = seenStamp;
          let denseOk = mark !== null;

          if (mark !== null) {
            for (const theirTarget of theirUsers!) {
              const ourTarget = mapOrCreateId(theirTarget);
              if (ourTarget >= 0 && ourTarget < mark.length) mark[ourTarget] = stamp;
              else denseOk = false;
              if (oldUsers.has(ourTarget)) kept++;
              else addedBuf.push(ourTarget);
            }
          } else {
            for (const theirTarget of theirUsers!) {
              const ourTarget = mapOrCreateId(theirTarget);
              if (oldUsers.has(ourTarget)) kept++;
              else addedBuf.push(ourTarget);
            }
          }

          const removedCount = oldSize - kept;
          const addedCount = addedBuf.length;

          if (removedCount > 0 || addedCount > 0) {
            const materialized = getMaterialized();
            if (isFollow) {
              followEdgesChanged = true;
              if (
                incrementalDistancesOk &&
                removedFollowTargets.length + addedFollowTargets.length + addedCount > MERGE_INCREMENTAL_DISTANCE_LIMIT
              ) {
                incrementalDistancesOk = false;
              }
            }

            if (removedCount === 0) {
              for (let i = 0; i < addedCount; i++) {
                const t = addedBuf[i];
                oldUsers.add(t);
                addCompactEdge(ourReverseMap, t, userId, materialized);
                if (isFollow && incrementalDistancesOk) {
                  addedFollowFollowers.push(userId);
                  addedFollowTargets.push(t);
                }
              }
            } else {
              const fd = isFollow && incrementalDistancesOk ? this.followDistanceByUser.get(userId) : undefined;
              if (denseOk && kept * 2 >= oldSize) {
                for (const currentUser of oldUsers) {
                  if (currentUser < 0 || currentUser >= mark!.length || mark![currentUser] !== stamp) {
                    oldUsers.delete(currentUser);
                    removeCompactEdge(ourReverseMap, currentUser, userId);
                    if (fd !== undefined && incrementalDistancesOk) {
                      const td = this.followDistanceByUser.get(currentUser);
                      if (td !== undefined && td > 0 && fd === td - 1) {
                        removedFollowTargets.push(currentUser);
                        if (removedFollowTargets.length + addedFollowTargets.length + addedCount > MERGE_INCREMENTAL_DISTANCE_LIMIT) {
                          incrementalDistancesOk = false;
                        }
                      }
                    }
                  }
                }
                for (let i = 0; i < addedCount; i++) {
                  const t = addedBuf[i];
                  oldUsers.add(t);
                  addCompactEdge(ourReverseMap, t, userId, materialized);
                  if (isFollow && incrementalDistancesOk) {
                    addedFollowFollowers.push(userId);
                    addedFollowTargets.push(t);
                  }
                }
              } else {
                const newUsers = new Set<number>();
                for (const theirTarget of theirUsers!) {
                  newUsers.add(mapOrCreateId(theirTarget));
                }
                for (const currentUser of oldUsers) {
                  if (kept === 0 || !newUsers.has(currentUser)) {
                    removeCompactEdge(ourReverseMap, currentUser, userId);
                    if (fd !== undefined && incrementalDistancesOk) {
                      const td = this.followDistanceByUser.get(currentUser);
                      if (td !== undefined && td > 0 && fd === td - 1) {
                        removedFollowTargets.push(currentUser);
                        if (removedFollowTargets.length + addedFollowTargets.length + addedCount > MERGE_INCREMENTAL_DISTANCE_LIMIT) {
                          incrementalDistancesOk = false;
                        }
                      }
                    }
                  }
                }
                for (let i = 0; i < addedCount; i++) {
                  const t = addedBuf[i];
                  addCompactEdge(ourReverseMap, t, userId, materialized);
                  if (isFollow && incrementalDistancesOk) {
                    addedFollowFollowers.push(userId);
                    addedFollowTargets.push(t);
                  }
                }
                ourUserMap.set(userId, newUsers);
              }
            }
            reverseOps += removedCount + addedCount;
          }
        }

        if (theirCreatedAt !== undefined) ourCreatedAtMap.set(userId, theirCreatedAt);

        // Adaptively switch to a single bulk reverse-index rebuild when heavy edge churn
        // makes incremental reverse updates more expensive than rebuilding once.
        if (!deferReverse && reverseOps >= 8192 && processedAuthors < totalAuthorsEstimate) {
          if (existingEdgesEstimate < 0) {
            let total = 0;
            for (const s of ourUserMap.values()) total += s.size;
            existingEdgesEstimate = total;
          }
          const remainingAuthors = totalAuthorsEstimate - processedAuthors;
          if (reverseOps * remainingAuthors > existingEdgesEstimate * processedAuthors * 0.45) {
            deferReverse = true;
            ourReverseMap.clear();
            if (isFollow) incrementalDistancesOk = false;
          }
        }
      };

      const maybeYield = async (): Promise<void> => {
        authorsSinceYield = 0;
        edgesSinceYield = 0;
        if (performance.now() - sliceStart >= MERGE_YIELD_BUDGET_MS) {
          yielded = true;
          const versionBefore = this.edgeVersion;
          await new Promise(resolve => setTimeout(resolve, 0));
          if (this.edgeVersion !== versionBefore) {
            idMap?.fill(-1);
            sparseIdMap?.clear();
          }
          sliceStart = performance.now();
        }
      };

      // Lists belong to the source graph's ID space. Iterate non-empty adjacency
      // rows first and visit timestamp-only empty lists only when any exist.
      let matchedTimestamps = 0;
      for (const [theirUserId, theirUsers] of theirUserMap) {
        const theirCreatedAt = theirCreatedAtMap.get(theirUserId);
        if (theirCreatedAt !== undefined) matchedTimestamps++;
        processEntry(theirUserId, theirCreatedAt, theirUsers);
        if (++authorsSinceYield >= 256 || edgesSinceYield >= 16_384) {
          await maybeYield();
        }
      }

      let remainingEmpty = theirCreatedAtMap.size - matchedTimestamps;
      if (remainingEmpty > 0) {
        const checkHasForward = theirUserMap.size > 0;
        for (const [theirUserId, theirCreatedAt] of theirCreatedAtMap) {
          if (checkHasForward && theirUserMap.has(theirUserId)) continue;
          processEntry(theirUserId, theirCreatedAt, undefined);
          if (--remainingEmpty === 0) break;
          if (++authorsSinceYield >= 256 || edgesSinceYield >= 16_384) {
            await maybeYield();
          }
        }
      }

      if (deferReverse) {
        await this.rebuildReverseMap(ourUserMap, ourReverseMap, getMaterialized, () => {
          yielded = true;
        });
      }
    };

    await mergeKind(
      true,
      this.followListCreatedAt,
      other.followListCreatedAt,
      this.followedByUser,
      other.followedByUser,
      this.followersByUser,
      () => this.followersMaterialized,
    );
    await mergeKind(
      false,
      this.muteListCreatedAt,
      other.muteListCreatedAt,
      this.mutedByUser,
      other.mutedByUser,
      this.userMutedBy,
      () => this.userMutedByMaterialized,
    );

    if (!followEdgesChanged) {
      if (other.mutedByUser.size > 0 || other.muteListCreatedAt.size > 0) {
        this.edgeVersion++;
      }
      if (this.recalculatingPromise) await this.recalculatingPromise;
      else if (this.followDistanceByUser.get(this.root) !== 0) {
        await this.recalculateFollowDistances(MERGE_RECALC_BATCH_SIZE);
      }
      return;
    }

    this.edgeVersion++;

    if (
      incrementalDistancesOk &&
      !yielded &&
      this.recalculatingPromise === null &&
      this.root === initialRoot &&
      this.followDistanceByUser.get(this.root) === 0
    ) {
      for (let i = 0; i < removedFollowTargets.length; i++) {
        const target = removedFollowTargets[i];
        const d = this.followDistanceByUser.get(target);
        if (d !== undefined && d > 0) this.raiseDistance(target);
      }
      for (let i = 0; i < addedFollowTargets.length; i++) {
        const fd = this.followDistanceByUser.get(addedFollowFollowers[i]);
        if (fd !== undefined) this.lowerDistance(addedFollowTargets[i], fd + 1);
      }
      return;
    }

    await this.recalculateFollowDistances(MERGE_RECALC_BATCH_SIZE);
  }

  *userIterator(upToDistance?: number): Generator<string> {
    const distances = Array.from(this.usersByFollowDistance.keys()).sort((a, b) => a - b);
    let mask: PprAdmittedMask | null | undefined;
    for (const distance of distances) {
      if (upToDistance !== undefined && distance > upToDistance) break;
      const users = this.usersByFollowDistance.get(distance);
      if (!users || users.size === 0) continue;
      if (distance <= DEFAULT_PPR_BFS_WARMUP_DISTANCE || this.pprMinRankRatio <= 0) {
        for (const user of users) yield this.str(user);
      } else {
        if (mask === undefined) mask = this.getPprAdmittedMask();
        for (const user of users) {
          if (this.isIdPprAdmitted(user, mask)) yield this.str(user);
        }
      }
    }
  }

  [Symbol.iterator](): Generator<string> {
    return this.userIterator();
  }

  getMutedByUser(user: string): Set<string> {
    return this.strings(this.mutedByUser, user);
  }

  getUserMutedBy(user: string): Set<string> {
    return this.stringsCompact(this.userMutedBy, user);
  }

  // follower and muter counts by distance
  stats(user: string): { [distance: number]: { followers: number; muters: number } } {
    return SocialGraphUtils.stats(this, user);
  }

  /**
   * Remove users who are muted by someone AND have zero followers.
   * O(M) to scan muted users + O(incident edges) to remove them.
   * Async and non-blocking with batching.
   */
  removeMutedNotFollowedUsers(
    batchSize = 10_000,
    logger: (phase: string, scanned: number, removed: number) => void = () => {}
  ): Promise<number> {
    return SocialGraphUtils.removeMutedNotFollowedUsers(this, batchSize, logger);
  }

  toBinaryChunks(
    maxNodes?: number,
    maxEdges?: number,
    maxDistance?: number,
    maxEdgesPerNode?: number,
    version?: 3 | 4 | 5
  ): AsyncGenerator<Uint8Array> {
    return Binary.toBinaryChunks(this, maxNodes, maxEdges, maxDistance, maxEdgesPerNode, version);
  }

  toBinary(
    maxNodes?: number,
    maxEdges?: number,
    maxDistance?: number,
    maxEdgesPerNode?: number,
    version?: 3 | 4 | 5
  ): Promise<Uint8Array> {
    return Binary.toBinary(this, maxNodes, maxEdges, maxDistance, maxEdgesPerNode, version);
  }

  static fromBinary(root: string, data: Uint8Array): Promise<SocialGraph> {
    return Binary.fromBinary(root, data);
  }

  static fromBinaryStream(root: string, stream: ReadableStream<Uint8Array>): Promise<SocialGraph> {
    return Binary.fromBinaryStream(root, stream);
  }
}
