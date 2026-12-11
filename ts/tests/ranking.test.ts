import {describe, expect, it} from 'vitest';
import {SocialGraph} from '../src/SocialGraph';
import {
  buildGraphUsers,
  calculateRanking,
  crawlFrontierAtDistance,
  createRankingSnapshot,
  DEFAULT_PPR_MIN_RANK_RATIO,
  type GraphBuildProgress,
} from '../src/ranking';
const key = (n: number) => n.toString(16).padStart(64, '0');
function graph(edges: number[][]) {
  const g = new SocialGraph(key(0));
  for (const [a, b] of edges) g.addFollower(key(a), key(b));
  return g;
}

// Deliberately dense, destination-first reference, independent of the compact
// snapshot's reachability order and source-first propagation implementation.
function referencePageRank(edges: number[][], mutes: Map<number, Set<number>>, size: number, damping: number, iterations: number) {
  const transition = Array.from({length: size}, () => new Array<number>(size).fill(0));
  for (let source = 0; source < size; source++) {
    const targets = [...new Set(edges.filter(([a, b]) => a === source && b !== source &&
      !(b !== 0 && mutes.get(0)?.has(b)) && !mutes.get(source)?.has(b)).map(([, b]) => b))];
    if (!targets.length) transition[source][0] = 1;
    else for (const target of targets) transition[source][target] = 1 / targets.length;
  }
  let values = new Array<number>(size).fill(0); values[0] = 1;
  for (let iteration = 0; iteration < iterations; iteration++) {
    values = values.map((_, target) => (target === 0 ? 1 - damping : 0) +
      damping * transition.reduce((sum, row, source) => sum + row[target] * values[source], 0));
  }
  return values;
}

describe('optional ranking', () => {
  it('matches a dense reference on branching, cyclic, dangling, and muted graphs', () => {
    let state = 0x3150;
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
    for (let fixture = 0; fixture < 8; fixture++) {
      const size = 25, edges: number[][] = [[0, 1], [0, 2]], mutes = new Map<number, Set<number>>();
      for (let source = 0; source < size; source++) {
        for (let target = 0; target < size; target++) {
          if (random() % 7 === 0) edges.push([source, target]);
          if (random() % 31 === 0) {
            if (!mutes.has(source)) mutes.set(source, new Set());
            mutes.get(source)!.add(target);
          }
        }
      }
      const g = graph(edges), data = g.getInternalData();
      for (const [source, targets] of mutes) data.mutedByUser.set(data.ids.id(key(source)), new Set([...targets].map(target => data.ids.id(key(target)))));
      const snapshot = createRankingSnapshot(g);
      for (const damping of [.1, .5, .85]) {
        const result = calculateRanking(snapshot, {damping, maxIterations: 5, tolerance: 1e-15});
        const expected = referencePageRank(edges, mutes, size, damping, result.iterations);
        for (let i = 0; i < size; i++) expect(result.get(key(i))).toBeCloseTo(expected[i], 13);
      }
    }
  });
  it('returns finite normalized PageRank, including dangling and isolated roots', () => {
    const snapshot = createRankingSnapshot(graph([[0,1],[0,2],[1,3]]));
    const result = calculateRanking(snapshot);
    expect(result.converged).toBe(true);
    expect(snapshot.keys.reduce((sum, k) => sum + result.get(k), 0)).toBeCloseTo(1, 10);
    expect(result.get(key(1))).toBeGreaterThan(result.get(key(3)));
    expect(result.get(key(1))).toBeCloseTo(result.get(key(2)), 12);
    expect(calculateRanking(createRankingSnapshot(graph([]))).get(key(0))).toBe(1);
  });
  it('more independently seeded routes give more support for both algorithms', () => {
    const g = graph([[0,1],[0,2],[0,3],[1,4],[1,5],[2,5],[1,6],[2,6],[3,6]]);
    for (const algorithm of ['pagerank','graperank'] as const) {
      const result = calculateRanking(createRankingSnapshot(g), {algorithm});
      expect(result.get(key(6))).toBeGreaterThan(result.get(key(5)));
      expect(result.get(key(5))).toBeGreaterThan(result.get(key(4)));
    }
  });
  it('PageRank divides influence instead of multiplying it across a large swarm', () => {
    const total = (size: number, cycle: boolean) => {
      const edges = [[0,1],[0,2]];
      for (let i = 0; i < size; i++) { edges.push([1,10+i]); if (cycle) edges.push([10+i,10+(i+1)%size]); }
      const r = calculateRanking(createRankingSnapshot(graph(edges)));
      return Array.from({length:size}, (_, i) => r.get(key(10+i))).reduce((a,b) => a+b,0);
    };
    expect(total(1000,false)).toBeCloseTo(total(1,false), 9);
    expect(total(1000,true)).toBeLessThan(.26);
  });
  it('documents that GrapeRank per-profile caps do not conserve group influence', () => {
    const edges = [[0,1]];
    for (let i = 10; i < 30; i++) { edges.push([1,i]); for (let j = 10; j < 30; j++) if (i !== j) edges.push([i,j]); }
    const r = calculateRanking(createRankingSnapshot(graph(edges)), {algorithm:'graperank'});
    const scores = Array.from({length:20}, (_,i) => r.get(key(i+10)));
    expect(scores.every(s => s >= 0 && s <= 1)).toBe(true);
    expect(scores.reduce((a,b) => a+b,0)).toBeGreaterThan(10);
  });
  it('root mutes remove an entire exclusive branch without mutating source lists', () => {
    const g = graph([[0,1],[0,2],[1,3]]), d = g.getInternalData();
    d.mutedByUser.set(d.ids.id(key(0)), new Set([d.ids.id(key(1))]));
    const snapshot = createRankingSnapshot(g);
    expect(snapshot.keys).toEqual([key(0),key(2)]);
    expect(g.getFollowedByUser(key(0)).has(key(1))).toBe(true);
    expect(calculateRanking(snapshot).get(key(3))).toBe(0);
  });
  it('trusted mutes reduce GrapeRank and override an author’s positive edge', () => {
    const g = graph([[0,1],[0,2],[1,3],[2,3]]), d = g.getInternalData();
    const before = calculateRanking(createRankingSnapshot(g), {algorithm:'graperank'}).get(key(3));
    d.mutedByUser.set(d.ids.id(key(2)),new Set([d.ids.id(key(3))]));
    expect(calculateRanking(createRankingSnapshot(g),{algorithm:'graperank'}).get(key(3))).toBeLessThan(before);
  });
  it('snapshots survive source edits and lookup of unknown keys stays read-only', () => {
    const g = graph([[0,1],[1,2]]), snap = createRankingSnapshot(g), result = calculateRanking(snap);
    const before = result.get(key(2));
    expect(result.get(key(999))).toBe(0); expect(g.getInternalData().ids.has(key(999))).toBe(false);
    g.removeFollower(key(1),key(2));
    expect(result.get(key(2))).toBe(before);
    expect(calculateRanking(createRankingSnapshot(g)).get(key(2))).toBe(0);
  });
  it('disconnected cycles cannot bootstrap authority and self-links add none', () => {
    const g = graph([[0,1],[2,3],[3,2],[1,1]]);
    for (const algorithm of ['pagerank','graperank'] as const) {
      const r = calculateRanking(createRankingSnapshot(g),{algorithm});
      expect(r.get(key(2))).toBe(0); expect(r.get(key(3))).toBe(0);
      expect(r.get(key(1))).toBeCloseTo(calculateRanking(createRankingSnapshot(graph([[0,1]])),{algorithm}).get(key(1)),12);
    }
  });
  it('bounds iterations, total work, and graph preparation without silent truncation', () => {
    const g = graph([[0,1],[1,2]]), snap = createRankingSnapshot(g);
    expect(() => createRankingSnapshot(g,{maxNodes:2})).toThrow('maxNodes');
    expect(() => createRankingSnapshot(g,{maxEdges:1})).toThrow('maxEdges');
    expect(() => calculateRanking(snap,{maxWork:1})).toThrow('maxWork');
    const bounded = calculateRanking(snap,{maxWork:10});
    expect(bounded.work).toBeLessThanOrEqual(10); expect(bounded.converged).toBe(false);
    expect(calculateRanking(snap,{maxIterations:1}).iterations).toBe(1);
    for (const damping of [0,1,NaN,Infinity]) expect(() => calculateRanking(snap,{damping})).toThrow('damping');
  });

  it('buildGraphUsers defaults to PPR, preserves bridge/overmute rules, and supports optional BFS + progress', () => {
    const g = new SocialGraph(key(0));
    const friends = Array.from({length: 20}, (_, i) => key(10 + i));
    g.handleEvent({kind: 3, pubkey: key(0), created_at: 100, content: '', sig: '', tags: friends.map((p) => ['p', p])}, true);
    const hop2 = Array.from({length: 200}, (_, i) => key(1000 + i));
    g.handleEvent({kind: 3, pubkey: friends[0], created_at: 101, content: '', sig: '', tags: hop2.map((p) => ['p', p])}, true);

    const organicH3 = key(2000), organicH4 = key(2001);
    for (let i = 0; i < 5; i++) {
      g.handleEvent({kind: 3, pubkey: hop2[i], created_at: 102, content: '', sig: '', tags: [['p', organicH3]]}, true);
    }
    g.handleEvent({kind: 3, pubkey: organicH3, created_at: 103, content: '', sig: '', tags: [['p', organicH4]]}, true);

    const sybilFeeder = key(3000);
    const h2Junk = Array.from({length: 4000}, (_, i) => key(3000 + i));
    g.handleEvent({kind: 3, pubkey: hop2[199], created_at: 104, content: '', sig: '', tags: h2Junk.map((p) => ['p', p])}, true);
    const sybilBots = Array.from({length: 4000}, (_, i) => key(10000 + i));
    g.handleEvent({kind: 3, pubkey: sybilFeeder, created_at: 105, content: '', sig: '', tags: sybilBots.map((p) => ['p', p])}, true);

    // Bad-neighborhood bridge at hop 1 following 10 root-muted spammers + bridgeChild
    const spammers = Array.from({length: 10}, (_, i) => key(20000 + i));
    const bridgeChild = key(29999);
    g.handleEvent({kind: 10000, pubkey: key(0), created_at: 106, content: '', sig: '', tags: spammers.map((p) => ['p', p])}, true);
    g.handleEvent({kind: 3, pubkey: friends[1], created_at: 107, content: '', sig: '', tags: [...spammers, bridgeChild].map((p) => ['p', p])}, true);

    const progress: GraphBuildProgress[] = [];
    const ppr = buildGraphUsers(g, {onProgress: (p) => progress.push(p)});
    expect(ppr.mode).toBe('ppr');
    expect(ppr.users).toContain(organicH3);
    expect(ppr.users).toContain(organicH4);
    expect(ppr.users).not.toContain(sybilBots[0]);
    expect(ppr.users).not.toContain(spammers[0]);
    expect(ppr.users).not.toContain(bridgeChild);
    expect(ppr.filteredOutByPpr).toBeGreaterThanOrEqual(4000);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1].progress).toBe(1);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i].progress).toBeGreaterThanOrEqual(progress[i - 1].progress - 1e-9);
    }

    const bfs = buildGraphUsers(g, {mode: 'bfs'});
    expect(bfs.users).toContain(organicH4);
    expect(bfs.users).toContain(sybilBots[0]);
    expect(bfs.users).not.toContain(bridgeChild);

    const frontier4 = crawlFrontierAtDistance(g, 4, {mode: 'ppr'});
    expect(frontier4).toContain(organicH4);
    expect(frontier4).not.toContain(sybilBots[0]);
    const frontier1 = crawlFrontierAtDistance(g, 1, {mode: 'ppr'});
    expect(frontier1).toContain(friends[0]);
    expect(frontier1).not.toContain(friends[1]); // bad-neighborhood bridge not expanded

    // Default getFollowDistance exposes exact BFS distances at all depths (no hidden PPR cutoff)
    expect(g.getPprMinRankRatio()).toBe(0);
    expect(g.getFollowDistance(organicH3)).toBe(3);
    expect(g.getFollowDistance(organicH4)).toBe(4);
    expect(g.getFollowDistance(sybilBots[0])).toBe(4);
    expect(g.getUsersByFollowDistance(4).has(sybilBots[0])).toBe(true);

    // Opt-in lazy PPR admission on getFollowDistance & getUsersByFollowDistance
    g.setPprMinRankRatio(DEFAULT_PPR_MIN_RANK_RATIO);
    expect(g.getFollowDistance(organicH3)).toBe(3);
    expect(g.getFollowDistance(organicH4)).toBe(4);
    expect(g.getFollowDistance(sybilBots[0])).toBe(1000);
    expect(g.getRawFollowDistance(sybilBots[0])).toBe(4);
    const d4 = g.getUsersByFollowDistance(4);
    expect(d4.has(organicH4)).toBe(true);
    expect(d4.has(sybilBots[0])).toBe(false);

    // Mutating graph to follow sybilBots[0] directly invalidates cache and admits it
    g.handleEvent({kind: 3, pubkey: hop2[0], created_at: 200, content: '', sig: '', tags: [['p', organicH3], ['p', sybilBots[0]]]}, true);
    expect(g.getFollowDistance(sybilBots[0])).toBe(3);

    // Disabling PPR admission restores raw BFS distances
    g.setPprMinRankRatio(0);
    expect(g.getFollowDistance(sybilBots[1])).toBe(4);
  });

  it('does not over-penalize low-follow roots for deeper organic hops in buildGraphUsers', () => {
    const g = new SocialGraph(key(1));
    const hub = key(2);
    g.handleEvent({kind: 3, pubkey: key(1), created_at: 100, content: '', sig: '', tags: [['p', hub]]}, true);
    const d2 = Array.from({length: 300}, (_, i) => key(100 + i));
    g.handleEvent({kind: 3, pubkey: hub, created_at: 101, content: '', sig: '', tags: d2.map((p) => ['p', p])}, true);
    const d3 = Array.from({length: 300}, (_, i) => key(1000 + i));
    g.handleEvent({kind: 3, pubkey: d2[0], created_at: 102, content: '', sig: '', tags: d3.map((p) => ['p', p])}, true);
    const d4 = Array.from({length: 300}, (_, i) => key(2000 + i));
    g.handleEvent({kind: 3, pubkey: d3[0], created_at: 103, content: '', sig: '', tags: d4.map((p) => ['p', p])}, true);
    const d5Organic = key(9999);
    g.handleEvent({kind: 3, pubkey: d4[0], created_at: 104, content: '', sig: '', tags: [['p', d5Organic]]}, true);

    const ppr = buildGraphUsers(g, {mode: 'ppr'});
    expect(ppr.users).toContain(d5Organic);
  });
});
