import { describe, it, expect } from 'vitest';
import { SocialGraph } from '../src/SocialGraph.js';
import { calculateRanking, createRankingSnapshot } from '../src/ranking.js';

const pubkeyN = (n: number) => n.toString(16).padStart(64, '0');
const eventIdN = (n: number) => 'e' + n.toString(16).padStart(63, '0');

const ADAM = pubkeyN(1);
const FIATJAF = pubkeyN(2);
const SNOWDEN = pubkeyN(3);
const BOB = pubkeyN(4);

function ev(pubkey: string, kind: number, created_at: number, tags: string[][], id = eventIdN(created_at)) {
  return { id, pubkey, kind, created_at, tags, content: '', sig: '00'.repeat(64) };
}

describe('kind 1984 reports, kind 5 deletions, and bad-neighborhood bridges', () => {
  it('counts kind 1984 reports in isOvermuted, negates when followed, and survives kind 10000 replacement', () => {
    const graph = new SocialGraph(ADAM);
    const target = pubkeyN(100);

    graph.handleEvent(ev(ADAM, 3, 1000, [['p', FIATJAF], ['p', SNOWDEN], ['p', BOB]]), true);
    graph.handleEvent(ev(FIATJAF, 3, 1001, [['p', target]]), false);
    expect(graph.isOvermuted(target)).toBe(false);

    // Unspecified reason + "other" reason both count.
    graph.handleEvent(ev(SNOWDEN, 1984, 1002, [['p', target]], eventIdN(1)), false);
    expect(graph.isReporting(SNOWDEN, target)).toBe(true);
    expect(graph.isActivelyReporting(SNOWDEN, target)).toBe(true);
    expect(graph.isOvermuted(target)).toBe(false); // 1 vs 1

    graph.handleEvent(ev(BOB, 1984, 1003, [['p', target, 'other']], eventIdN(2)), false);
    expect(graph.isOvermuted(target)).toBe(true); // 2 > 1

    // Following target negates BOB's report.
    graph.handleEvent(ev(BOB, 3, 1004, [['p', target]]), false);
    expect(graph.isReporting(BOB, target)).toBe(true);
    expect(graph.isActivelyReporting(BOB, target)).toBe(false);
    expect(graph.isOvermuted(target)).toBe(false);

    // Unfollowing reactivates BOB's report.
    graph.handleEvent(ev(BOB, 3, 1005, []), false);
    expect(graph.isActivelyReporting(BOB, target)).toBe(true);
    expect(graph.isOvermuted(target)).toBe(true);

    // Replacing SNOWDEN's kind 10000 mute list does NOT wipe kind 1984 report.
    graph.handleEvent(ev(SNOWDEN, 10000, 1006, []), false);
    expect(graph.isReporting(SNOWDEN, target)).toBe(true);
    expect(graph.isOvermuted(target)).toBe(true);

    // Deleting BOB's report + SNOWDEN also muting in kind 10000 must NOT double-count SNOWDEN.
    graph.handleEvent(ev(BOB, 5, 1007, [['e', eventIdN(2)]]), false);
    expect(graph.isReporting(BOB, target)).toBe(false);
    graph.handleEvent(ev(SNOWDEN, 10000, 1008, [['p', target]]), false);
    expect(graph.isOvermuted(target)).toBe(false); // still 1 unique muter/reporter vs 1 follower
  });

  it('handles kind 5 deletion ownership, duplicates, retraction tags, and out-of-order tombstones', () => {
    const graph = new SocialGraph(ADAM);
    const target = pubkeyN(200);
    graph.handleEvent(ev(ADAM, 3, 1000, [['p', FIATJAF], ['p', SNOWDEN]]), true);

    // Retraction tag ("unhidden") ignored.
    graph.handleEvent(ev(FIATJAF, 1984, 1001, [['p', target, 'unhidden']], eventIdN(10)), false);
    expect(graph.isReporting(FIATJAF, target)).toBe(false);

    // Duplicate reports from FIATJAF.
    const r1 = ev(FIATJAF, 1984, 1002, [['p', target, 'spam']], eventIdN(11));
    const r2 = ev(FIATJAF, 1984, 1003, [['p', target, 'illegal']], eventIdN(12));
    graph.handleEvent(r1, false);
    graph.handleEvent(r2, false);
    expect(graph.isOvermuted(target)).toBe(true);

    // Wrong author cannot delete.
    graph.handleEvent(ev(SNOWDEN, 5, 1004, [['e', eventIdN(11)], ['k', '1984']]), false);
    expect(graph.isReporting(FIATJAF, target)).toBe(true);

    // Deleting r1 keeps r2 active.
    graph.handleEvent(ev(FIATJAF, 5, 1005, [['e', eventIdN(11)]]), false);
    expect(graph.isReporting(FIATJAF, target)).toBe(true);

    // Deleting r2 removes edge and tombstones r1/r2.
    graph.handleEvent(ev(FIATJAF, 5, 1006, [['e', eventIdN(12)]]), false);
    expect(graph.isReporting(FIATJAF, target)).toBe(false);
    expect(graph.isOvermuted(target)).toBe(false);
    graph.handleEvent(r1, false);
    expect(graph.isReporting(FIATJAF, target)).toBe(false);

    // Out-of-order kind 5 with k=1984 blocks late kind 1984.
    graph.handleEvent(ev(SNOWDEN, 5, 1007, [['e', eventIdN(17)], ['k', '1984']]), false);
    graph.handleEvent(ev(SNOWDEN, 1984, 1006, [['p', target, 'spam']], eventIdN(17)), false);
    expect(graph.isReporting(SNOWDEN, target)).toBe(false);
  });

  it('blocks propagation through bad-neighborhood and churn bridges without blocking normal heavy followers', () => {
    const graph = new SocialGraph(ADAM);
    const badBridge = pubkeyN(10);
    const normalHeavy = pubkeyN(11);
    const churnBot = pubkeyN(12);
    const badChild = pubkeyN(20);
    const normalChild = pubkeyN(21);
    const churnChild = pubkeyN(22);

    const overmutedTargets = Array.from({ length: 10 }, (_, i) => pubkeyN(1000 + i));
    graph.handleEvent(ev(ADAM, 3, 1000, [['p', badBridge], ['p', normalHeavy], ['p', churnBot]]), true);
    graph.handleEvent(ev(ADAM, 10000, 1001, overmutedTargets.map(pk => ['p', pk])), true);

    const badFollows = [...overmutedTargets, badChild, ...Array.from({ length: 19 }, (_, i) => pubkeyN(2000 + i))];
    graph.handleEvent(ev(badBridge, 3, 1002, badFollows.map(pk => ['p', pk])), false);

    const heavyFollows = [...overmutedTargets, normalChild, ...Array.from({ length: 109 }, (_, i) => pubkeyN(3000 + i))];
    graph.handleEvent(ev(normalHeavy, 3, 1003, heavyFollows.map(pk => ['p', pk])), false);

    graph.handleEvent(ev(churnBot, 3, 1004, [['p', churnChild]]), false);

    expect(graph.isBadNeighborhoodBridge(badBridge)).toBe(true);
    expect(graph.isBadNeighborhoodBridge(normalHeavy)).toBe(false);
    expect(graph.isBadNeighborhoodBridge(churnBot)).toBe(false);
    expect([...graph.getNonPropagatingBridges()]).toEqual([badBridge]);

    const allowlist = graph.getNonOvermutedUsersInDistanceOrder(undefined, {}, [churnBot]);
    expect(allowlist).toContain(badBridge);
    expect(allowlist).toContain(churnBot);
    expect(allowlist).toContain(normalHeavy);
    expect(allowlist).toContain(normalChild);
    expect(allowlist).not.toContain(badChild);
    expect(allowlist).not.toContain(churnChild);

    // Policy-filtered PageRank + GrapeRank stop flow through badBridge & churnBot.
    const snap = createRankingSnapshot(graph, { policy: {}, extraNonPropagating: [churnBot] });
    const pr = calculateRanking(snap, { algorithm: 'pagerank' });
    expect(pr.get(badChild)).toBe(0);
    expect(pr.get(churnChild)).toBe(0);
    expect(pr.get(normalChild)).toBeGreaterThan(0);

    // GrapeRank lowers score for targets actively reported by non-root accounts.
    graph.handleEvent(ev(normalHeavy, 1984, 1005, [['p', normalChild, 'spam']], eventIdN(40)), false);
    // normalHeavy follows normalChild, so report is negated -> GrapeRank unaffected.
    const grNegated = calculateRanking(createRankingSnapshot(graph), { algorithm: 'graperank' }).get(normalChild);
    // Add report from churnBot (does not follow normalChild) -> GrapeRank drops!
    graph.handleEvent(ev(churnBot, 1984, 1006, [['p', normalChild, 'spam']], eventIdN(41)), false);
    const grReported = calculateRanking(createRankingSnapshot(graph), { algorithm: 'graperank' }).get(normalChild);
    expect(grReported).toBeLessThan(grNegated);
  });
});
