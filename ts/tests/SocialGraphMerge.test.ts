import { describe, expect, it } from 'vitest';
import { SocialGraph } from '../src/SocialGraph';

const key = (id: number) => id.toString(16).padStart(64, '0');
const root = key(1);
const author = key(2);
const oldTarget = key(3);
const newTarget = key(4);
const decoy = key(5);

function list(graph: SocialGraph, kind: 3 | 10000, pubkey: string, targets: string[], created_at: number) {
  graph.handleEvent({
    id: '', sig: '', content: '', kind, pubkey, created_at,
    tags: targets.map(target => ['p', target]),
  }, true, Infinity);
}

function snapshot(graph: SocialGraph) {
  const { ids, str: _str, ...maps } = graph.getInternalData();
  return {
    ids: Array.from(ids),
    maps: Object.fromEntries(Object.entries(maps).map(([name, map]) => [
      name, Array.from(map as Map<number, number | Set<number>>, ([id, value]) =>
        [id, value instanceof Set ? Array.from(value) : value]),
    ])),
    distances: Array.from(ids, ([, pubkey]) => [pubkey, graph.getFollowDistance(pubkey)]),
  };
}

describe('SocialGraph.merge', () => {
  it('keeps a retained root mute attached to its pubkey when bundled IDs differ', async () => {
    const retained = new SocialGraph(root);
    list(retained, 10000, root, [oldTarget], 10);
    const bundled = new SocialGraph(root);
    bundled.addFollower(root, decoy);

    await bundled.merge(retained);

    expect(bundled.getMutedByUser(root)).toEqual(new Set([oldTarget]));
    expect(bundled.getUserMutedBy(oldTarget)).toEqual(new Set([root]));
    expect(bundled.getUserMutedBy(decoy)).toEqual(new Set());
    // A source without a follow list must not erase a bundled follow list.
    expect(bundled.getFollowedByUser(root)).toEqual(new Set([decoy]));
    expect(bundled.getFollowDistance(decoy)).toBe(1);
  });

  it.each([3, 10000] as const)('remaps both author and target IDs for kind %i and updates reverse indexes', async kind => {
    const source = new SocialGraph(root);
    list(source, 3, root, [author], 10);
    list(source, kind, author, [newTarget], 30);
    const destination = new SocialGraph(root);
    // Allocate IDs in a different order than the source graph.
    for (const key of [decoy, oldTarget, newTarget]) destination.getInternalData().ids.id(key);
    list(destination, 3, root, [author], 10);
    list(destination, kind, author, [oldTarget], 20);
    await source.recalculateFollowDistances();
    const before = snapshot(source);
    expect(source.getInternalData().ids.id(author)).not.toBe(destination.getInternalData().ids.id(author));
    expect(source.getInternalData().ids.id(newTarget)).not.toBe(destination.getInternalData().ids.id(newTarget));

    await destination.merge(source);

    const forward = kind === 3 ? 'getFollowedByUser' : 'getMutedByUser';
    const reverse = kind === 3 ? 'getFollowersByUser' : 'getUserMutedBy';
    const timestamp = kind === 3 ? 'getFollowListCreatedAt' : 'getMuteListCreatedAt';
    expect(destination[forward](author)).toEqual(new Set([newTarget]));
    expect(destination[forward](decoy)).toEqual(new Set());
    expect(destination[reverse](newTarget)).toEqual(new Set([author]));
    expect(destination[reverse](oldTarget)).toEqual(new Set());
    expect(destination[timestamp](author)).toBe(30);
    expect(destination.getFollowDistance(root)).toBe(0);
    expect(destination.getFollowDistance(author)).toBe(1);
    expect(destination.getFollowDistance(newTarget)).toBe(kind === 3 ? 2 : 1000);
    expect(destination.getFollowDistance(oldTarget)).toBe(1000);
    expect(snapshot(source)).toEqual(before);
  });

  it.each([3, 10000] as const)('applies a newer empty kind %i list even when its author is disconnected in the source', async kind => {
    const destination = new SocialGraph(root);
    list(destination, 3, root, [author], 10);
    list(destination, kind, author, [oldTarget], 20);
    const source = new SocialGraph(decoy);
    source.getFollowDistance(newTarget);
    list(source, kind, author, [], 30);
    await source.recalculateFollowDistances();
    expect(source.getFollowDistance(author)).toBe(1000);

    await destination.merge(source);

    expect(destination.getRoot()).toBe(root);
    const forward = kind === 3 ? 'getFollowedByUser' : 'getMutedByUser';
    const reverse = kind === 3 ? 'getFollowersByUser' : 'getUserMutedBy';
    const timestamp = kind === 3 ? 'getFollowListCreatedAt' : 'getMuteListCreatedAt';
    expect(destination[forward](author)).toEqual(new Set());
    expect(destination[reverse](oldTarget)).toEqual(new Set());
    expect(destination[timestamp](author)).toBe(30);
    expect(destination.getFollowDistance(author)).toBe(1);
    expect(destination.getFollowDistance(oldTarget)).toBe(1000);
    // Replaying the older list cannot restore the removed relationship.
    list(destination, kind, author, [oldTarget], 20);
    expect(destination[forward](author)).toEqual(new Set());
  });

  it.each([3, 10000] as const)('preserves newer and equal destination kind %i lists, including timestamp zero', async kind => {
    for (const [ours, theirs] of [[30, 20], [20, 20], [0, 0]]) {
      const destination = new SocialGraph(root);
      destination.getFollowDistance(oldTarget);
      destination.getFollowDistance(newTarget);
      list(destination, kind, root, [oldTarget], ours);
      const source = new SocialGraph(root);
      source.getFollowDistance(oldTarget);
      source.getFollowDistance(newTarget);
      list(source, kind, root, [newTarget], theirs);

      await destination.merge(source);

      const forward = kind === 3 ? 'getFollowedByUser' : 'getMutedByUser';
      const reverse = kind === 3 ? 'getFollowersByUser' : 'getUserMutedBy';
      const timestamp = kind === 3 ? 'getFollowListCreatedAt' : 'getMuteListCreatedAt';
      expect(destination[forward](root)).toEqual(new Set([oldTarget]));
      expect(destination[reverse](oldTarget)).toEqual(new Set([root]));
      expect(destination[reverse](newTarget)).toEqual(new Set());
      expect(destination[timestamp](root)).toBe(ours);
    }
  });

  it('merges timestamp-free programmatic follows without aliasing the source sets', async () => {
    const destination = new SocialGraph(root);
    destination.getFollowDistance(decoy);
    const source = new SocialGraph(root);
    source.addFollower(root, author);
    source.addFollower(author, newTarget);
    const before = snapshot(source);

    await destination.merge(source);

    expect(destination.getFollowedByUser(root)).toEqual(new Set([author]));
    expect(destination.getFollowersByUser(newTarget)).toEqual(new Set([author]));
    expect(destination.getFollowDistance(newTarget)).toBe(2);
    expect(destination.getFollowListCreatedAt(root)).toBeUndefined();
    destination.removeFollower(author, newTarget);
    expect(snapshot(source)).toEqual(before);
  });

  it('recomputes all distances after a newer root list removes a whole branch', async () => {
    const destination = new SocialGraph(root);
    list(destination, 3, root, [author], 10);
    list(destination, 3, author, [oldTarget], 10);
    const source = new SocialGraph(root);
    list(source, 3, root, [], 20);

    await destination.merge(source);

    expect(destination.getFollowedByUser(root)).toEqual(new Set());
    expect(destination.getFollowersByUser(author)).toEqual(new Set());
    expect(destination.getFollowDistance(root)).toBe(0);
    expect(destination.getFollowDistance(author)).toBe(1000);
    expect(destination.getFollowDistance(oldTarget)).toBe(1000);
    expect(destination.getUsersByFollowDistance(1)).toEqual(new Set());
    expect(destination.getUsersByFollowDistance(2)).toEqual(new Set());
  });

  it('handles self-merge and empty-source merge without mutating state', async () => {
    const graph = new SocialGraph(root);
    list(graph, 3, root, [author], 10);
    graph.addFollower(author, newTarget);
    list(graph, 10000, root, [oldTarget], 15);
    const before = snapshot(graph);

    await graph.merge(graph);
    expect(snapshot(graph)).toEqual(before);

    await graph.merge(new SocialGraph(decoy));
    expect(snapshot(graph)).toEqual(before);
  });

  it.each([3, 10000] as const)('enforces NIP-01 revision tie-breaking, completeness repair, and stale revision clearing for kind %i', async kind => {
    const ev = (pubkey: string, targets: string[], created_at: number, idNum: number) => ({
      id: key(idNum), sig: '', content: '', kind, pubkey, created_at,
      tags: targets.map(t => ['p', t]),
    });
    const forward = kind === 3 ? 'getFollowedByUser' : 'getMutedByUser';
    const reverse = kind === 3 ? 'getFollowersByUser' : 'getUserMutedBy';

    // Equal timestamp: lower event id wins; higher loses
    const dst = new SocialGraph(root);
    dst.handleEvent(ev(root, [oldTarget], 50, 20), true, Infinity);
    const srcHigher = new SocialGraph(root);
    srcHigher.handleEvent(ev(root, [newTarget], 50, 30), true, Infinity);
    await dst.merge(srcHigher);
    expect(dst[forward](root)).toEqual(new Set([oldTarget]));
    expect(dst.getListRevision(root, kind)?.id).toBe(key(20));

    const srcLower = new SocialGraph(root);
    srcLower.handleEvent(ev(root, [newTarget], 50, 10), true, Infinity);
    await dst.merge(srcLower);
    expect(dst[forward](root)).toEqual(new Set([newTarget]));
    expect(dst[reverse](oldTarget)).toEqual(new Set());
    expect(dst[reverse](newTarget)).toEqual(new Set([root]));
    expect(dst.getListRevision(root, kind)).toEqual({ id: key(10), created_at: 50, complete: true });

    // Mutating source revision after merge must not alias destination
    srcLower.markListIncomplete(root, kind);
    expect(dst.getListRevision(root, kind)?.complete).toBe(true);

    // Equal timestamp & equal id: complete repairs incomplete, incomplete never overwrites complete
    dst.markListIncomplete(root, kind);
    const srcComplete = new SocialGraph(root);
    srcComplete.handleEvent(ev(root, [oldTarget, newTarget], 50, 10), true, Infinity);
    await dst.merge(srcComplete);
    expect(dst[forward](root)).toEqual(new Set([oldTarget, newTarget]));
    expect(dst.getListRevision(root, kind)?.complete).toBe(true);

    // Newer timestamp without revision clears stale revision metadata
    const srcNoRev = new SocialGraph(root);
    list(srcNoRev, kind, root, [decoy], 60);
    await dst.merge(srcNoRev);
    expect(dst[forward](root)).toEqual(new Set([decoy]));
    expect(dst.getListRevision(root, kind)).toBeUndefined();

    // Incomplete newer revision cannot overwrite an existing programmatic list
    const progDst = new SocialGraph(root);
    if (kind === 3) progDst.addFollower(root, oldTarget);
    else list(progDst, 10000, root, [oldTarget], 1);
    const partialSrc = new SocialGraph(root);
    partialSrc.handleEvent(ev(root, [newTarget], 100, 5), true, Infinity);
    partialSrc.markListIncomplete(root, kind);
    await progDst.merge(partialSrc);
    expect(progDst[forward](root)).toEqual(new Set([oldTarget]));
  });

  it('covers identical, add-only, small-diff, and heavy-churn updates while preserving materialized reverse maps', async () => {
    const dst = new SocialGraph(root);
    const u = (n: number) => key(100 + n);
    list(dst, 3, root, [u(1), u(2), u(3), u(4)], 10);
    list(dst, 10000, root, [u(10), u(11)], 10);

    // Materialize reverse maps before merge and retain their Map references
    const internal = dst.getInternalData();
    const followersMapRef = internal.followersByUser;
    const mutersMapRef = internal.userMutedBy;

    // 1. Identical edge set with newer timestamp
    const same = new SocialGraph(root);
    list(same, 3, root, [u(1), u(2), u(3), u(4)], 20);
    await dst.merge(same);
    expect(dst.getFollowListCreatedAt(root)).toBe(20);
    expect(dst.getFollowedByUser(root)).toEqual(new Set([u(1), u(2), u(3), u(4)]));

    // 2. Pure additions
    const added = new SocialGraph(root);
    list(added, 3, root, [u(1), u(2), u(3), u(4), u(5), u(6)], 30);
    await dst.merge(added);
    expect(dst.getFollowedByUser(root)).toEqual(new Set([u(1), u(2), u(3), u(4), u(5), u(6)]));
    expect(dst.getFollowDistance(u(6))).toBe(1);

    // 3. Small diff (majority kept -> in-place stamp diff)
    const smallDiff = new SocialGraph(root);
    list(smallDiff, 3, root, [u(1), u(2), u(3), u(4), u(5), u(7)], 40);
    await dst.merge(smallDiff);
    expect(dst.getFollowedByUser(root)).toEqual(new Set([u(1), u(2), u(3), u(4), u(5), u(7)]));
    expect(dst.getFollowDistance(u(6))).toBe(1000);
    expect(dst.getFollowDistance(u(7))).toBe(1);
    expect(dst.getFollowersByUser(u(6))).toEqual(new Set());

    // 4. Heavy churn (majority removed -> fresh Set replacement)
    const heavy = new SocialGraph(root);
    list(heavy, 3, root, [u(8), u(9)], 50);
    list(heavy, 10000, root, [u(12)], 50);
    await dst.merge(heavy);
    expect(dst.getFollowedByUser(root)).toEqual(new Set([u(8), u(9)]));
    expect(dst.getMutedByUser(root)).toEqual(new Set([u(12)]));
    expect(dst.getFollowDistance(u(1))).toBe(1000);
    expect(dst.getFollowDistance(u(8))).toBe(1);

    // Reverse maps kept object identity and remained materialized (all values are Sets)
    expect(dst.getInternalData().followersByUser).toBe(followersMapRef);
    expect(dst.getInternalData().userMutedBy).toBe(mutersMapRef);
    for (const v of followersMapRef.values()) expect(v).toBeInstanceOf(Set);
    for (const v of mutersMapRef.values()) expect(v).toBeInstanceOf(Set);
  });

  it('builds exact forward, reverse, and distance indexes across cold bulk and warm churn reverse rebuilds', async () => {
    const authors = 120;
    const nodes = 300;
    const deg = 20; // 2400 edges -> triggers cold deferReverse (>= 1024 edges)

    const src1 = new SocialGraph(key(1));
    // Shift IDs in src1
    for (let i = nodes; i >= 1; i--) src1.getInternalData().ids.id(key(i));
    for (let a = 1; a <= authors; a++) {
      const targets: string[] = [];
      for (let j = 1; j <= deg; j++) {
        const t = ((a * 17 + j * 13) % nodes) + 1;
        if (t !== a) targets.push(key(t));
      }
      list(src1, 3, key(a), targets, 100);
    }

    // Cold merge into materialized destination
    const dst = new SocialGraph(key(1));
    const followersRef = dst.getInternalData().followersByUser;
    await dst.merge(src1);

    expect(dst.getInternalData().followersByUser).toBe(followersRef);
    for (const v of followersRef.values()) expect(v).toBeInstanceOf(Set);
    expect(dst.size()).toEqual(src1.size());
    for (let i = 1; i <= nodes; i++) {
      expect(dst.getFollowersByUser(key(i))).toEqual(src1.getFollowersByUser(key(i)));
      expect(dst.getFollowDistance(key(i))).toBe(src1.getFollowDistance(key(i)));
    }

    // Warm 100% churn (> 8192 reverse ops -> triggers adaptive switch to deferReverse!)
    const bigAuthors = 350;
    const bigNodes = 500;
    const bigDeg = 20; // 7000 old + 7000 new = 14000 ops > 8192
    const warmDst = new SocialGraph(key(1));
    const warmSrc = new SocialGraph(key(1));
    for (let a = 1; a <= bigAuthors; a++) {
      const oldT: string[] = [];
      const newT: string[] = [];
      for (let j = 0; j < bigDeg; j++) {
        const t1 = ((a + j * 3) % bigNodes) + 1;
        const t2 = ((a + 200 + j * 7) % bigNodes) + 1;
        if (t1 !== a) oldT.push(key(t1));
        if (t2 !== a) newT.push(key(t2));
      }
      list(warmDst, 3, key(a), oldT, 100);
      list(warmSrc, 3, key(a), newT, 200);
    }
    const warmFollowersRef = warmDst.getInternalData().followersByUser;
    await warmDst.merge(warmSrc);
    expect(warmDst.getInternalData().followersByUser).toBe(warmFollowersRef);
    for (const v of warmFollowersRef.values()) expect(v).toBeInstanceOf(Set);
    for (let i = 1; i <= bigNodes; i++) {
      expect(warmDst.getFollowedByUser(key(i))).toEqual(warmSrc.getFollowedByUser(key(i)));
      expect(warmDst.getFollowersByUser(key(i))).toEqual(warmSrc.getFollowersByUser(key(i)));
      expect(warmDst.getFollowDistance(key(i))).toBe(warmSrc.getFollowDistance(key(i)));
    }
  });

  it('merges graphs with sparse legacy IDs identically to dense graphs', async () => {
    // Force sparse mode in UniqueIds via tryInsertUnique with ID > 1_000_000
    const makeSparse = (rootKey: string, baseId: number) => {
      const g = new SocialGraph(rootKey);
      const ids = g.getInternalData().ids;
      ids.tryInsertUnique(baseId, key(9999));
      expect(ids.isDense).toBe(false);
      return g;
    };

    const dst = makeSparse(root, 1_500_000);
    list(dst, 3, root, [author, oldTarget], 10);
    list(dst, 3, author, [decoy], 10);

    const src = makeSparse(root, 2_500_000);
    list(src, 3, root, [author, newTarget], 20);
    list(src, 10000, root, [oldTarget], 20);

    await dst.merge(src);

    expect(dst.getFollowedByUser(root)).toEqual(new Set([author, newTarget]));
    expect(dst.getFollowersByUser(oldTarget)).toEqual(new Set());
    expect(dst.getFollowersByUser(newTarget)).toEqual(new Set([root]));
    expect(dst.getMutedByUser(root)).toEqual(new Set([oldTarget]));
    expect(dst.getUserMutedBy(oldTarget)).toEqual(new Set([root]));
    expect(dst.getFollowDistance(author)).toBe(1);
    expect(dst.getFollowDistance(newTarget)).toBe(1);
    expect(dst.getFollowDistance(decoy)).toBe(2);
    expect(dst.getFollowDistance(oldTarget)).toBe(1000);

    const sizeBeforeRecalc = dst.size();
    await dst.recalculateFollowDistances();
    expect(dst.size()).toEqual(sizeBeforeRecalc);
  });

  it('matches exact BFS distances and bidirectional reverse indexes across randomized multi-author merges', async () => {
    let seed = 1337;
    const rand = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;

    for (const [nodeCount, rounds] of [[12, 40], [45, 25]] as const) {
      const dst = new SocialGraph(key(0));
      for (let round = 0; round < rounds; round++) {
        const src = new SocialGraph(key(rand(nodeCount)));
        // Shuffle numeric ID allocation in src
        const shift = rand(nodeCount);
        for (let i = 0; i < nodeCount; i++) src.getInternalData().ids.id(key((i + shift) % nodeCount));

        const authorsInRound = 1 + rand(Math.min(8, nodeCount));
        for (let a = 0; a < authorsInRound; a++) {
          const authorIdx = rand(nodeCount);
          const kind = rand(4) === 0 ? 10000 : 3;
          const ts = rand(10);
          const edgeCount = rand(6);
          const targets: string[] = [];
          for (let e = 0; e < edgeCount; e++) {
            const t = rand(nodeCount);
            if (t !== authorIdx) targets.push(key(t));
          }
          if (rand(8) === 0 && kind === 3 && targets.length > 0) {
            // Programmatic timestamp-free follow
            src.addFollower(key(authorIdx), targets[0]);
          } else {
            list(src, kind, key(authorIdx), targets, ts);
          }
        }

        const srcBefore = snapshot(src);
        await dst.merge(src);

        // Source must never be mutated
        expect(snapshot(src)).toEqual(srcBefore);

        // Verify bidirectional forward <-> reverse consistency
        for (let i = 0; i < nodeCount; i++) {
          const pk = key(i);
          for (const target of dst.getFollowedByUser(pk)) {
            expect(dst.getFollowersByUser(target).has(pk)).toBe(true);
          }
          for (const follower of dst.getFollowersByUser(pk)) {
            expect(dst.getFollowedByUser(follower).has(pk)).toBe(true);
          }
          for (const target of dst.getMutedByUser(pk)) {
            expect(dst.getUserMutedBy(target).has(pk)).toBe(true);
          }
          for (const muter of dst.getUserMutedBy(pk)) {
            expect(dst.getMutedByUser(muter).has(pk)).toBe(true);
          }
        }

        // Verify distances & distance buckets match fresh full BFS exactly
        const mergedDistances = Array.from({ length: nodeCount }, (_, i) => dst.getFollowDistance(key(i)));
        const mergedBuckets = new Map<number, Set<string>>();
        for (let d = 0; d < nodeCount; d++) {
          const b = dst.getUsersByFollowDistance(d);
          if (b.size) mergedBuckets.set(d, b);
        }
        const mergedSize = dst.size();

        await dst.recalculateFollowDistances(1000, 1e9, () => {});
        expect(mergedDistances).toEqual(Array.from({ length: nodeCount }, (_, i) => dst.getFollowDistance(key(i))));
        for (let d = 0; d < nodeCount; d++) {
          expect(mergedBuckets.get(d) ?? new Set()).toEqual(dst.getUsersByFollowDistance(d));
        }
        expect(mergedSize).toEqual(dst.size());
      }
    }
  });
});
