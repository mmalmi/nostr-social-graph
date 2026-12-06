import { describe, expect, it } from 'vitest';
import { SocialGraph } from '../src/SocialGraph';
import { fromBinary } from '../src/SocialGraphBinary';
import { SocialGraphUtils } from '../src/SocialGraphUtils';
import { canonicalNodeId } from '../src/UniqueIds';
import { canonicalPubKey } from '../src/utils';
import { graphSyncAuthors } from '../src/publicGraphSync';
import { createRankingSnapshot, calculateRanking, type RankingGraph } from '../src/ranking';

const key = (id: number) => id.toString(16).padStart(64, '0');
const list = (author: number, targets: number[], created_at: number, kind: 3 | 10000 = 3, idNum?: number) => ({
  id: key(idNum ?? created_at * 1000 + author),
  sig: '',
  content: '',
  kind,
  pubkey: key(author),
  created_at,
  tags: targets.map((id) => ['p', key(id)]),
});

describe('core performance & correctness regressions', () => {
  it('isOvermuted handles closer followers, unreachable muters, root case, and float thresholds', () => {
    const graph = new SocialGraph(key(0));
    // 0 -> 1 -> 2, and 99 (unreachable) mutes 2
    graph.handleEvent([
      list(0, [1], 10),
      list(1, [2], 10),
      list(99, [2], 10, 10000),
    ], true);

    // Unreachable muter alone never overmutes
    expect(graph.isOvermuted(key(2), 1)).toBe(false);
    expect(graph.isOvermuted(key(2), Number.POSITIVE_INFINITY)).toBe(false);

    // Distance-2 muter beaten by distance-1 follower
    graph.handleEvent([
      list(1, [2, 3], 11),
      list(3, [2], 11, 10000),
    ], true);
    expect(graph.isOvermuted(key(2), 1)).toBe(false);
    expect(graph.isOvermuted(key(2), 100)).toBe(false);
    expect(graph.isOvermuted(key(2), Number.POSITIVE_INFINITY)).toBe(false);

    // Equal distance: 1 follower (1) and 1 muter (4) at distance 1
    graph.handleEvent([
      list(0, [1, 4], 12),
      list(4, [2], 12, 10000),
    ], true);
    expect(graph.isOvermuted(key(2), 0)).toBe(false);
    expect(graph.isOvermuted(key(2), -1)).toBe(false);
    expect(graph.isOvermuted(key(2), Number.NaN)).toBe(false);
    expect(graph.isOvermuted(key(2), 1)).toBe(false);
    expect(graph.isOvermuted(key(2), 1.01)).toBe(true);
    expect(graph.isOvermuted(key(2), Number.POSITIVE_INFINITY)).toBe(true);

    // Root is never overmuted regardless of hex case
    graph.handleEvent(list(1, [0], 13, 10000), true);
    expect(graph.isOvermuted(key(0).toUpperCase(), 100)).toBe(false);
  });

  it('handleEvent diff updates preserve exact distances on unchanged refreshes and simultaneous unfollow+follow', async () => {
    const graph = new SocialGraph(key(0));
    graph.handleEvent([
      list(0, [1, 2], 10),
      list(1, [10, 11, 12, 13], 10),
      list(10, [20], 10),
      list(11, [21], 10),
      list(2, [30], 10),
      list(30, [21], 10),
    ], true);

    // Unchanged follow list with newer timestamp updates revision without mutating edges
    expect(graph.handleEvent(list(1, [10, 11, 12, 13], 20, 3, 9001), true)).toBe(true);
    expect(graph.getListRevision(key(1), 3)).toEqual({ id: key(9001), created_at: 20, complete: true });
    expect(graph.getFollowDistance(key(20))).toBe(3);

    // Simultaneous bulk unfollow (10, 11) + new follow (14 -> 22)
    graph.handleEvent(list(14, [22], 15), true);
    graph.handleEvent(list(1, [12, 13, 14], 30), true);

    const liveDistances = [0, 1, 2, 10, 11, 12, 13, 14, 20, 21, 22, 30].map((u) => graph.getFollowDistance(key(u)));
    expect(liveDistances).toEqual([0, 1, 1, 1000, 1000, 2, 2, 2, 1000, 3, 3, 2]);

    await graph.recalculateFollowDistances(1000, 1e9, () => {});
    const recalcDistances = [0, 1, 2, 10, 11, 12, 13, 14, 20, 21, 22, 30].map((u) => graph.getFollowDistance(key(u)));
    expect(liveDistances).toEqual(recalcDistances);
  });

  it('batchRemoveUsers and removeMutedNotFollowedUsers clean all incident edges and empty distance buckets', async () => {
    const graph = new SocialGraph(key(0));
    graph.handleEvent([
      list(0, [1], 10),
      list(1, [2], 10),
      list(1, [3, 4], 10, 10000),
      list(3, [1], 10),
      list(3, [2], 10, 10000),
    ], true);

    const removed = await graph.removeMutedNotFollowedUsers();
    expect(removed).toBe(2); // 3 and 4 have muters and zero followers
    expect(graph.getMutedByUser(key(1)).size).toBe(0);
    expect(graph.getUserMutedBy(key(2)).size).toBe(0);
    expect(graph.getFollowersByUser(key(1))).toEqual(new Set([key(0)]));

    // Removing the only distance-2 user also removes the empty distance-2 bucket
    const id2 = graph.getInternalData().ids.get(key(2))!;
    SocialGraphUtils.batchRemoveUsers(graph, [id2]);
    expect(graph.size().sizeByDistance[2]).toBeUndefined();
    expect(graph.isFollowing(key(1), key(2))).toBe(false);
    expect(graph.getFollowersByUser(key(2)).size).toBe(0);
  });

  it('fromBinary preserves strict mobile checks and fast alias-free roundtrip with revisions', async () => {
    const graph = new SocialGraph(key(0));
    graph.handleEvent([
      list(0, [1, 2], 100, 3, 500),
      list(1, [3], 101, 3, 501),
      list(0, [4], 102, 10000, 502),
      list(2, [], 103, 3, 503),
    ], true);

    const bytes = await graph.toBinary();
    const restored = await fromBinary(key(0), bytes, true);
    expect(restored.size()).toEqual(graph.size());
    expect(restored.getListRevision(key(0), 3)).toEqual({ id: key(500), created_at: 100, complete: true });
    expect(restored.getListRevision(key(2), 3)).toEqual({ id: key(503), created_at: 103, complete: true });
    expect(restored.getFollowDistance(key(3))).toBe(2);
    expect(restored.isMuting(key(0), key(4))).toBe(true);
  });

  it('compacts sparse v4 snapshot IDs to dense storage on load without losing semantics', async () => {
    const graph = new SocialGraph(key(0));
    const ids = graph.getInternalData().ids;
    // Inject sparse legacy IDs (> 1_000_000) to force sparse v4 encoding
    ids.tryInsertUnique(1_200_000, key(10));
    ids.tryInsertUnique(1_500_000, key(11));
    expect(ids.isDense).toBe(false);
    graph.handleEvent([
      list(0, [10], 100, 3, 600),
      list(10, [11], 101, 3, 601),
      list(0, [11], 102, 10000, 602),
    ], true);

    const v4 = await graph.toBinary(undefined, undefined, undefined, undefined, 4);
    const restored = await fromBinary(key(0), v4, true);
    expect(restored.getInternalData().ids.isDense).toBe(true);
    expect(restored.size()).toEqual(graph.size());
    expect(restored.getFollowDistance(key(10))).toBe(1);
    expect(restored.getFollowDistance(key(11))).toBe(2);
    expect(restored.getFollowersByUser(key(11))).toEqual(new Set([key(10)]));
    expect(restored.getUserMutedBy(key(11))).toEqual(new Set([key(0)]));
    expect(restored.getListRevision(key(10), 3)).toEqual({ id: key(601), created_at: 101, complete: true });

    // v5 output is identical whether encoded from sparse or dense graph
    const v5Sparse = await graph.toBinary(undefined, undefined, undefined, undefined, 5);
    const v5Dense = await restored.toBinary(undefined, undefined, undefined, undefined, 5);
    expect(v5Dense).toEqual(v5Sparse);
  });

  it('graphSyncAuthors matches distance-then-lexicographic reference ordering and filters non-hex IDs', () => {
    const graph = new SocialGraph(key(5));
    graph.handleEvent([
      list(5, [3, 1], 10),
      list(3, [4, 2], 10),
      list(9, [8], 10), // unreachable
    ], true);
    graph.addFollower(key(5), 'not-a-hex-pubkey');
    graph.addFollower(key(5), '6b7f5df4-1d2d-43a7-9b87-873e41a2d99a');

    const fast = graphSyncAuthors(graph);
    const hex = /^[0-9a-f]{64}$/;
    const expected = [...new Set(Array.from(graph.getInternalData().ids, ([, k]) => k))]
      .filter(k => hex.test(k))
      .map(k => ({ k, d: graph.getFollowDistance(k) }))
      .sort((a, b) => a.d - b.d || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
      .map(({ k }) => k);
    expect(fast).toEqual(expected);
  });

  it('dense and sparse ranking snapshot paths produce identical PageRank and GrapeRank scores', () => {
    const graph = new SocialGraph(key(0));
    graph.handleEvent([
      list(0, [1, 2], 10),
      list(1, [2, 3, 4], 10),
      list(2, [3, 5], 10),
      list(3, [1], 10),
      list(1, [5], 10, 10000),
      list(0, [4], 10, 10000),
    ], true);

    const internal = graph.getInternalData();
    const sparseMock: RankingGraph = {
      getRoot: () => graph.getRoot(),
      getInternalData: () => ({
        ids: { has: (k: string) => internal.ids.has(k), id: (k: string) => internal.ids.id(k) },
        str: internal.str,
        followedByUser: internal.followedByUser,
        mutedByUser: internal.mutedByUser,
      }),
    };

    const denseSnap = createRankingSnapshot(graph);
    const sparseSnap = createRankingSnapshot(sparseMock);
    expect(denseSnap.keys).toEqual(sparseSnap.keys);
    expect(denseSnap.offsets).toEqual(sparseSnap.offsets);
    expect(denseSnap.targets).toEqual(sparseSnap.targets);
    expect(denseSnap.muteOffsets).toEqual(sparseSnap.muteOffsets);
    expect(denseSnap.muteTargets).toEqual(sparseSnap.muteTargets);

    for (const algorithm of ['pagerank', 'graperank'] as const) {
      const rDense = calculateRanking(denseSnap, { algorithm });
      const rSparse = calculateRanking(sparseSnap, { algorithm });
      expect(rDense.iterations).toBe(rSparse.iterations);
      for (const k of denseSnap.keys) {
        expect(rDense.get(k)).toBe(rSparse.get(k));
      }
    }
  });

  it('canonicalNodeId and canonicalPubKey handle hex case, non-hex, and unknown lookups accurately', () => {
    const lower = key(0xabcdef);
    const upper = lower.toUpperCase();
    const nonHex64 = 'g'.repeat(64);
    const nonHexUpper64 = 'A' + 'g'.repeat(63);
    expect(canonicalNodeId(lower)).toBe(lower);
    expect(canonicalNodeId(upper)).toBe(lower);
    expect(canonicalNodeId(nonHex64)).toBe(nonHex64);
    expect(canonicalNodeId(nonHexUpper64)).toBe(nonHexUpper64);
    expect(canonicalNodeId('short')).toBe('short');

    expect(canonicalPubKey(lower)).toBe(lower);
    expect(canonicalPubKey(upper)).toBe(lower);
    expect(canonicalPubKey(nonHex64)).toBeNull();
    expect(canonicalPubKey(nonHexUpper64)).toBeNull();
    expect(canonicalPubKey('short')).toBeNull();
  });
});
