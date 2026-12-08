import { SocialGraph, CompactEdgeEntry, DistanceTable, removeCompactEdge } from './SocialGraph.js';
import { UID } from './UniqueIds.js';

export const DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS = 10;
export const DEFAULT_BRIDGE_MIN_OVERMUTED_RATIO = 0.10;

export interface PropagationPolicy {
  overmuteThreshold?: number;
  /** Minimum count of overmuted follows before blocking outgoing propagation. `0` disables the heuristic. */
  minOvermutedFollows?: number;
  /** Minimum fraction (0..1) of follows that must be overmuted to block outgoing propagation. */
  minOvermutedRatio?: number;
}

const MAX_DENSE_MASK_SLOTS = 4_000_000;

interface CompactIdMask {
  has(id: number): boolean;
  add(id: number): boolean;
  delete(id: number): void;
}

function createIdMask(denseLength: number): CompactIdMask {
  if (denseLength > 0 && denseLength <= MAX_DENSE_MASK_SLOTS) {
    const buf = new Uint8Array(denseLength);
    let sparse: Set<number> | null = null;
    return {
      has(id: number) {
        if (id >= 0 && id < denseLength) return buf[id] !== 0;
        return sparse !== null && sparse.has(id);
      },
      add(id: number) {
        if (id >= 0 && id < denseLength) {
          if (buf[id] !== 0) return false;
          buf[id] = 1;
          return true;
        }
        if (sparse === null) sparse = new Set();
        if (sparse.has(id)) return false;
        sparse.add(id);
        return true;
      },
      delete(id: number) {
        if (id >= 0 && id < denseLength) buf[id] = 0;
        else sparse?.delete(id);
      },
    };
  }
  const set = new Set<number>();
  return {
    has: (id) => set.has(id),
    add: (id) => {
      if (set.has(id)) return false;
      set.add(id);
      return true;
    },
    delete: (id) => { set.delete(id); },
  };
}

function entryHas(entry: CompactEdgeEntry | undefined, value: number): boolean {
  if (entry === undefined) return false;
  return typeof entry === 'number' ? entry === value : entry.has(value);
}

function entrySize(entry: CompactEdgeEntry | undefined): number {
  if (entry === undefined) return 0;
  return typeof entry === 'number' ? 1 : entry.size;
}

export class SocialGraphUtils {
  /**
   * Remove users who are muted by someone AND have zero followers.
   * Uses the reverse follower index in O(M) + O(incident edges).
   */
  static async removeMutedNotFollowedUsers(
    graph: SocialGraph,
    batchSize = 10_000,
    logger: (phase: string, scanned: number, removed: number) => void = () => {}
  ): Promise<number> {
    const graphAny = graph as any;
    const followersByUser: Map<number, CompactEdgeEntry> = graphAny.followersByUser;
    const userMutedBy: Map<number, CompactEdgeEntry> = graphAny.userMutedBy;
    const userReportedBy: Map<number, CompactEdgeEntry> | undefined = graphAny.userReportedBy;
    const root: number = graphAny.root;
    const mutedEntries = Array.from(userMutedBy.entries());
    const usersToRemoveSet = new Set<number>();

    logger('Scanning muted users', 0, 0);
    for (let i = 0; i < mutedEntries.length; ) {
      const end = Math.min(i + batchSize, mutedEntries.length);
      for (; i < end; i++) {
        const [user, muters] = mutedEntries[i];
        if (user !== root && entrySize(muters) > 0 && entrySize(followersByUser.get(user)) === 0) {
          usersToRemoveSet.add(user);
        }
      }
      logger('Scanning muted users', i, usersToRemoveSet.size);
      if (i < mutedEntries.length) await new Promise(resolve => setTimeout(resolve, 0));
    }

    if (userReportedBy && userReportedBy.size > 0) {
      for (const [user, reporters] of userReportedBy) {
        if (user !== root && entrySize(reporters) > 0 && entrySize(followersByUser.get(user)) === 0) {
          usersToRemoveSet.add(user);
        }
      }
    }

    const usersToRemove = Array.from(usersToRemoveSet);
    if (usersToRemove.length > 0) {
      logger('Removing users', mutedEntries.length, usersToRemove.length);
      SocialGraphUtils.batchRemoveUsers(graph, usersToRemove);
    }
    logger('Cleanup complete', mutedEntries.length, usersToRemove.length);
    return usersToRemove.length;
  }

  /**
   * Remove multiple users in O(incident edges) using forward and reverse adjacency indexes.
   */
  static batchRemoveUsers(graph: SocialGraph, usersToRemove: number[]): void {
    if (!usersToRemove.length) return;
    const graphAny = graph as any;
    const ids = graphAny.ids;
    const listRevisions: Map<string, { complete: boolean }> = graphAny.listRevisions;

    const uniqueUsers = new Set<number>(usersToRemove);
    const removedData: Array<{
      user: number;
      followed: Set<number> | undefined;
      followers: CompactEdgeEntry | undefined;
      muted: Set<number> | undefined;
      muters: CompactEdgeEntry | undefined;
      reported: Set<number> | undefined;
      reporters: CompactEdgeEntry | undefined;
    }> = [];

    for (const revision of listRevisions.values()) revision.complete = false;
    if (typeof graphAny.edgeVersion === 'number') graphAny.edgeVersion++;

    const reportedByUser: Map<number, Set<number>> | undefined = graphAny.reportedByUser;
    const userReportedBy: Map<number, CompactEdgeEntry> | undefined = graphAny.userReportedBy;

    for (const user of uniqueUsers) {
      const followed: Set<number> | undefined = graphAny.followedByUser.get(user);
      const followers: CompactEdgeEntry | undefined = graphAny.followersByUser.get(user);
      const muted: Set<number> | undefined = graphAny.mutedByUser.get(user);
      const muters: CompactEdgeEntry | undefined = graphAny.userMutedBy.get(user);
      const reported: Set<number> | undefined = reportedByUser?.get(user);
      const reporters: CompactEdgeEntry | undefined = userReportedBy?.get(user);
      removedData.push({ user, followed, followers, muted, muters, reported, reporters });

      const str = ids.getStr(user);
      if (str !== undefined) {
        listRevisions.delete(`3:${str}`);
        listRevisions.delete(`10000:${str}`);
      }
      ids.remove(user);

      const distance = graphAny.followDistanceByUser.get(user);
      if (distance !== undefined) {
        const bucket = graphAny.usersByFollowDistance.get(distance);
        if (bucket?.delete(user) && !bucket.size) graphAny.usersByFollowDistance.delete(distance);
      }

      graphAny.followDistanceByUser.delete(user);
      graphAny.followedByUser.delete(user);
      graphAny.followersByUser.delete(user);
      graphAny.followListCreatedAt.delete(user);
      graphAny.mutedByUser.delete(user);
      graphAny.userMutedBy.delete(user);
      graphAny.muteListCreatedAt.delete(user);
      reportedByUser?.delete(user);
      userReportedBy?.delete(user);
    }

    for (const { user, followed, followers, muted, muters, reported, reporters } of removedData) {
      if (followers !== undefined) {
        if (typeof followers === 'number') {
          if (!uniqueUsers.has(followers)) graphAny.followedByUser.get(followers)?.delete(user);
        } else {
          for (const follower of followers) {
            if (!uniqueUsers.has(follower)) graphAny.followedByUser.get(follower)?.delete(user);
          }
        }
      }
      if (followed) {
        for (const target of followed) {
          if (!uniqueUsers.has(target)) removeCompactEdge(graphAny.followersByUser, target, user);
        }
      }
      if (muters !== undefined) {
        if (typeof muters === 'number') {
          if (!uniqueUsers.has(muters)) graphAny.mutedByUser.get(muters)?.delete(user);
        } else {
          for (const muter of muters) {
            if (!uniqueUsers.has(muter)) graphAny.mutedByUser.get(muter)?.delete(user);
          }
        }
      }
      if (muted) {
        for (const target of muted) {
          if (!uniqueUsers.has(target)) removeCompactEdge(graphAny.userMutedBy, target, user);
        }
      }
      if (reporters !== undefined && reportedByUser) {
        if (typeof reporters === 'number') {
          if (!uniqueUsers.has(reporters)) {
            const set = reportedByUser.get(reporters);
            if (set?.delete(user) && set.size === 0) reportedByUser.delete(reporters);
          }
        } else {
          for (const reporter of reporters) {
            if (!uniqueUsers.has(reporter)) {
              const set = reportedByUser.get(reporter);
              if (set?.delete(user) && set.size === 0) reportedByUser.delete(reporter);
            }
          }
        }
      }
      if (reported && userReportedBy) {
        for (const target of reported) {
          if (!uniqueUsers.has(target)) removeCompactEdge(userReportedBy, target, user);
        }
      }
    }

    const reportEvents: Map<string, { author: number; targets: number | number[] }> | undefined = graphAny.reportEvents;
    if (reportEvents && reportEvents.size > 0) {
      for (const [eid, rec] of reportEvents) {
        if (uniqueUsers.has(rec.author)) {
          reportEvents.delete(eid);
        } else if (typeof rec.targets === 'number') {
          if (uniqueUsers.has(rec.targets)) reportEvents.delete(eid);
        } else {
          const remaining = rec.targets.filter(t => !uniqueUsers.has(t));
          if (remaining.length === 0) reportEvents.delete(eid);
          else if (remaining.length === 1) rec.targets = remaining[0];
          else if (remaining.length !== rec.targets.length) rec.targets = remaining;
        }
      }
    }
    const duplicateReportCounts: Map<string, number> | undefined = graphAny.duplicateReportCounts;
    if (duplicateReportCounts && duplicateReportCounts.size > 0) {
      for (const key of Array.from(duplicateReportCounts.keys())) {
        const split = key.indexOf(':');
        const a = Number(key.slice(0, split));
        const t = Number(key.slice(split + 1));
        if (uniqueUsers.has(a) || uniqueUsers.has(t)) duplicateReportCounts.delete(key);
      }
    }
    const deletedReportEvents: Set<string> | undefined = graphAny.deletedReportEvents;
    if (deletedReportEvents && deletedReportEvents.size > 0) {
      for (const key of Array.from(deletedReportEvents)) {
        const a = Number(key.slice(0, key.indexOf(':')));
        if (uniqueUsers.has(a)) deletedReportEvents.delete(key);
      }
    }
  }

  /**
   * Remove a user by ID from all internal data structures (backward compatibility)
   */
  static removeUserById(graph: SocialGraph, user: UID): void {
    SocialGraphUtils.batchRemoveUsers(graph, [user]);
  }

  /**
   * Get follower and muter counts by distance for a user
   */
  static stats(graph: SocialGraph, user: string): { [distance: number]: { followers: number; muters: number } } {
    const stats: { [distance: number]: { followers: number; muters: number } } = {};
    const graphAny = graph as any;
    const userId = graphAny.ids.get(user);
    if (userId === undefined) return stats;

    const distances: DistanceTable = graphAny.followDistanceByUser;
    const followers: CompactEdgeEntry | undefined = graphAny.followersByUser.get(userId);
    if (followers !== undefined) {
      if (typeof followers === 'number') {
        const distance = distances.get(followers);
        if (distance !== undefined) (stats[distance] ??= { followers: 0, muters: 0 }).followers++;
      } else {
        for (const follower of followers) {
          const distance = distances.get(follower);
          if (distance !== undefined) (stats[distance] ??= { followers: 0, muters: 0 }).followers++;
        }
      }
    }

    const muters: CompactEdgeEntry | undefined = graphAny.userMutedBy.get(userId);
    if (muters !== undefined) {
      if (typeof muters === 'number') {
        const distance = distances.get(muters);
        if (distance !== undefined) (stats[distance] ??= { followers: 0, muters: 0 }).muters++;
      } else {
        for (const muter of muters) {
          const distance = distances.get(muter);
          if (distance !== undefined) (stats[distance] ??= { followers: 0, muters: 0 }).muters++;
        }
      }
    }
    return stats;
  }

  /**
   * Get followers set for a user ID (helper method)
   * Uses reverse index for O(1) lookup.
   */
  static getFollowersSet(graph: SocialGraph, id: number): Set<number> {
    const entry: CompactEdgeEntry | undefined = (graph as any).followersByUser.get(id);
    if (entry === undefined) return new Set<number>();
    return typeof entry === 'number' ? new Set([entry]) : entry;
  }

  /**
   * Check if a user has any followers at any distance (efficient implementation)
   */
  static hasFollowers(graph: SocialGraph, user: string): boolean {
    const graphAny = graph as any;
    const userId = graphAny.ids.get(user);
    return userId !== undefined && entrySize(graphAny.followersByUser.get(userId)) > 0;
  }

  /**
   * Zero-allocation overmute check by internal numeric ID.
   * Only the closest distance with any follower, muter, or active reporter
   * (kind 1984 not negated by a current follow) decides the outcome.
   */
  static isOvermutedById(graph: SocialGraph, userId: number, threshold = 1): boolean {
    const graphAny = graph as any;
    const root: number = graphAny.root;
    if (userId === root) return false;

    const mutersEntry: CompactEdgeEntry | undefined = graphAny.userMutedBy.get(userId);
    const reportersEntry: CompactEdgeEntry | undefined = graphAny.userReportedBy?.get(userId);
    if (mutersEntry === undefined && reportersEntry === undefined) return false;

    const distances: DistanceTable = graphAny.followDistanceByUser;
    let minDist = Infinity;
    let mutersAtMin = 0;

    if (mutersEntry !== undefined) {
      if (typeof mutersEntry === 'number') {
        if (mutersEntry === root) return true;
        const d = distances.get(mutersEntry);
        if (d !== undefined) { minDist = d; mutersAtMin = 1; }
      } else if (mutersEntry.size > 0) {
        if (mutersEntry.has(root)) return true;
        for (const muter of mutersEntry) {
          const d = distances.get(muter);
          if (d === undefined) continue;
          if (d < minDist) { minDist = d; mutersAtMin = 1; }
          else if (d === minDist) mutersAtMin++;
        }
      }
    }

    if (reportersEntry !== undefined) {
      const followersEntry: CompactEdgeEntry | undefined = graphAny.followersByUser.get(userId);
      const considerReporter = (reporter: number): boolean => {
        if (entryHas(mutersEntry, reporter)) return false;
        // Currently following a user negates a non-replaceable kind 1984 report.
        if (entryHas(followersEntry, reporter)) return false;
        if (reporter === root) return true;
        const d = distances.get(reporter);
        if (d !== undefined) {
          if (d < minDist) { minDist = d; mutersAtMin = 1; }
          else if (d === minDist) mutersAtMin++;
        }
        return false;
      };
      if (typeof reportersEntry === 'number') {
        if (considerReporter(reportersEntry)) return true;
      } else {
        for (const reporter of reportersEntry) {
          if (considerReporter(reporter)) return true;
        }
      }
    }

    const maxFollowers = mutersAtMin * threshold;
    if (!mutersAtMin || !(maxFollowers > 0)) return false;

    const followersEntry: CompactEdgeEntry | undefined = graphAny.followersByUser.get(userId);
    if (followersEntry !== undefined) {
      if (typeof followersEntry === 'number') {
        const d = distances.get(followersEntry);
        if (d !== undefined && (d < minDist || (d === minDist && 1 >= maxFollowers))) return false;
      } else {
        let followersAtMin = 0;
        for (const follower of followersEntry) {
          const d = distances.get(follower);
          if (d === undefined) continue;
          if (d < minDist) return false;
          if (d === minDist && ++followersAtMin >= maxFollowers) return false;
        }
      }
    }
    return true;
  }

  /**
   * Check if a user is "overmuted" - where muters * threshold > followers
   * at the closest distance where they have any followers or muters.
   */
  static isOvermuted(graph: SocialGraph, user: string, threshold = 1): boolean {
    const userId = (graph as any).ids.get(user);
    return userId !== undefined && SocialGraphUtils.isOvermutedById(graph, userId, threshold);
  }

  /**
   * Single-user check for whether `user` is a bad-neighborhood bridge,
   * exiting early once the threshold is guaranteed met or unreachable.
   */
  static isBadNeighborhoodBridge(
    graph: SocialGraph,
    user: string,
    policy: PropagationPolicy = {},
  ): boolean {
    const graphAny = graph as any;
    const userId: number | undefined = graphAny.ids.get(user);
    if (userId === undefined || userId === graphAny.root) return false;
    const threshold = policy.overmuteThreshold ?? 1;
    const minFollows = policy.minOvermutedFollows ?? DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS;
    const minRatio = policy.minOvermutedRatio ?? DEFAULT_BRIDGE_MIN_OVERMUTED_RATIO;
    if (minFollows <= 0 || !(minRatio > 0)) return false;

    const followed: Set<number> | undefined = graphAny.followedByUser.get(userId);
    if (!followed || followed.size < minFollows) return false;
    const total = followed.size;
    const required = Math.max(minFollows, Math.ceil(total * minRatio), 1);
    if (required > total) return false;

    let omCount = 0;
    let seen = 0;
    for (const target of followed) {
      seen++;
      if (SocialGraphUtils.isOvermutedById(graph, target, threshold)) {
        if (++omCount >= required) return true;
      }
      if (omCount + (total - seen) < required) return false;
    }
    return false;
  }

  /**
   * Compute `(overmuted, nonPropagating, bridges)` in `O(|negTargets| + |E_into_overmuted|)`
   * by inverting through `followersByUser` of only the overmuted nodes.
   */
  static computePropagationMasks(
    graph: SocialGraph,
    policy: PropagationPolicy = {},
    extraNonPropagating?: Iterable<string>,
  ): { overmuted: CompactIdMask; nonPropagating: CompactIdMask; bridges: number[] } {
    const graphAny = graph as any;
    const ids = graphAny.ids;
    const denseLen = ids.isDense ? ids.denseLength : 0;
    const root: number = graphAny.root;
    const threshold = policy.overmuteThreshold ?? 1;
    const minFollows = policy.minOvermutedFollows ?? DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS;
    const minRatio = policy.minOvermutedRatio ?? DEFAULT_BRIDGE_MIN_OVERMUTED_RATIO;

    const overmuted = createIdMask(denseLen);
    const nonPropagating = createIdMask(denseLen);
    const checked = createIdMask(denseLen);
    const overmutedIds: number[] = [];

    const userMutedBy: Map<number, CompactEdgeEntry> = graphAny.userMutedBy;
    for (const [userId, muters] of userMutedBy) {
      if (entrySize(muters) === 0 || !checked.add(userId)) continue;
      if (SocialGraphUtils.isOvermutedById(graph, userId, threshold)) {
        overmuted.add(userId);
        overmutedIds.push(userId);
      }
    }
    const userReportedBy: Map<number, CompactEdgeEntry> | undefined = graphAny.userReportedBy;
    if (userReportedBy) {
      for (const [userId, reporters] of userReportedBy) {
        if (entrySize(reporters) === 0 || !checked.add(userId)) continue;
        if (SocialGraphUtils.isOvermutedById(graph, userId, threshold)) {
          overmuted.add(userId);
          overmutedIds.push(userId);
        }
      }
    }

    const bridges: number[] = [];
    if (minFollows > 0 && minRatio > 0 && overmutedIds.length >= minFollows) {
      const followersByUser: Map<number, CompactEdgeEntry> = graphAny.followersByUser;
      const followedByUser: Map<number, Set<number>> = graphAny.followedByUser;
      const useDenseCounts = denseLen > 0 && denseLen <= MAX_DENSE_MASK_SLOTS;
      const denseCounts = useDenseCounts ? new Uint32Array(denseLen) : null;
      let sparseCounts = useDenseCounts ? null : new Map<number, number>();
      const candidates: number[] = [];

      const incFollower = (follower: number) => {
        let next: number;
        if (denseCounts !== null && follower >= 0 && follower < denseLen) {
          next = ++denseCounts[follower];
        } else {
          if (sparseCounts === null) sparseCounts = new Map<number, number>();
          next = (sparseCounts.get(follower) ?? 0) + 1;
          sparseCounts.set(follower, next);
        }
        if (next === minFollows) candidates.push(follower);
      };

      for (let i = 0; i < overmutedIds.length; i++) {
        const followers = followersByUser.get(overmutedIds[i]);
        if (followers === undefined) continue;
        if (typeof followers === 'number') {
          incFollower(followers);
        } else {
          for (const follower of followers) incFollower(follower);
        }
      }

      for (let i = 0; i < candidates.length; i++) {
        const userId = candidates[i];
        if (userId === root) continue;
        const followed = followedByUser.get(userId);
        if (!followed || followed.size === 0) continue;
        const omCount =
          denseCounts !== null && userId >= 0 && userId < denseLen
            ? denseCounts[userId]
            : (sparseCounts?.get(userId) ?? 0);
        if (omCount / followed.size >= minRatio && nonPropagating.add(userId)) {
          bridges.push(userId);
        }
      }
    }

    if (extraNonPropagating) {
      for (const pubkey of extraNonPropagating) {
        const id: number | undefined = ids.get(pubkey);
        if (id !== undefined && id !== root) nonPropagating.add(id);
      }
    }
    nonPropagating.delete(root);

    return { overmuted, nonPropagating, bridges };
  }

  static getNonPropagatingBridges(
    graph: SocialGraph,
    policy: PropagationPolicy = {},
  ): Set<string> {
    const graphAny = graph as any;
    const { bridges } = SocialGraphUtils.computePropagationMasks(graph, policy);
    const result = new Set<string>();
    for (let i = 0; i < bridges.length; i++) {
      result.add(graphAny.str(bridges[i]));
    }
    return result;
  }

  /**
   * Return connected users in follow-distance order (optionally bounded by
   * `maxDistance`), excluding overmuted users and refusing to propagate through
   * overmuted or bad-neighborhood / extra non-propagating bridges.
   */
  static getNonOvermutedUsersInDistanceOrder(
    graph: SocialGraph,
    maxDistance?: number,
    policy: PropagationPolicy = {},
    extraNonPropagating?: Iterable<string>,
  ): string[] {
    const graphAny = graph as any;
    const ids = graphAny.ids;
    const denseLen = ids.isDense ? ids.denseLength : 0;
    const denseStrs: readonly (string | undefined)[] | null = ids.denseStrings ?? null;
    const root: number = graphAny.root;
    const followedByUser: Map<number, Set<number>> = graphAny.followedByUser;

    const { overmuted, nonPropagating } = SocialGraphUtils.computePropagationMasks(
      graph,
      policy,
      extraNonPropagating,
    );
    const visited = createIdMask(denseLen);
    visited.add(root);
    const queueUsers: number[] = [root];
    const queueDists: number[] = [0];
    const users: string[] = [];

    for (let head = 0; head < queueUsers.length; head++) {
      const user = queueUsers[head];
      const dist = queueDists[head];
      const key = denseStrs !== null ? denseStrs[user] : ids.getStr(user);
      if (key !== undefined) users.push(key);
      if (maxDistance !== undefined && dist >= maxDistance) continue;
      if (user !== root && nonPropagating.has(user)) continue;
      const followed = followedByUser.get(user);
      if (!followed || followed.size === 0) continue;
      const nextDist = dist + 1;
      for (const target of followed) {
        if (!visited.add(target)) continue;
        if (overmuted.has(target)) continue;
        queueUsers.push(target);
        queueDists.push(nextDist);
      }
    }
    return users;
  }

  /**
   * Prune all overmuted users from the graph, processing by distance (closest first).
   * Returns the total number of users removed.
   */
  static async pruneOvermutedUsers(
    graph: SocialGraph,
    threshold = 1,
    logger: (distance: number, scanned: number, removed: number) => void = () => {}
  ): Promise<number> {
    let totalRemoved = 0;
    const graphAny = graph as any;

    for (let distance = 1; distance <= 20; distance++) {
      const usersAtDistance: Set<number> | undefined = graphAny.usersByFollowDistance.get(distance);
      if (!usersAtDistance?.size) break;

      const overmutedUsers: number[] = [];
      for (const userId of usersAtDistance) {
        if (SocialGraphUtils.isOvermutedById(graph, userId, threshold)) {
          overmutedUsers.push(userId);
        }
      }

      logger(distance, usersAtDistance.size, overmutedUsers.length);

      if (overmutedUsers.length > 0) {
        SocialGraphUtils.batchRemoveUsers(graph, overmutedUsers);
        totalRemoved += overmutedUsers.length;
      }
    }

    await graph.recalculateFollowDistances();
    return totalRemoved;
  }
}
