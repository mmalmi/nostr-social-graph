// Repository interop test: emit deterministic fixtures from the TypeScript API.
import {SocialGraph} from '../src/SocialGraph';
import {calculateRanking, createRankingSnapshot} from '../src/ranking';

const fixtures = [];
let state = 0x3150;
const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
for (let fixture = 0; fixture < 8; fixture++) {
  const edges: number[][] = [[0, 1], [0, 2]], mutes: number[][] = [];
  const graph = new SocialGraph('0');
  for (let a = 0; a < 25; a++) {
    for (let b = 0; b < 25; b++) {
      if (random() % 7 === 0) edges.push([a, b]);
      if (random() % 31 === 0) mutes.push([a, b]);
    }
  }
  for (const [a, b] of edges) graph.addFollower(String(a), String(b));
  const data = graph.getInternalData();
  for (const [a, b] of mutes) {
    const owner = data.ids.id(String(a));
    if (!data.mutedByUser.has(owner)) data.mutedByUser.set(owner, new Set());
    data.mutedByUser.get(owner)!.add(data.ids.id(String(b)));
  }
  const snapshot = createRankingSnapshot(graph);
  const results = [0.1, 0.5, 0.85].flatMap(damping => [5, 64].map(maxIterations => {
    const result = calculateRanking(snapshot, {damping, maxIterations});
    return {damping, maxIterations, iterations: result.iterations, converged: result.converged,
      residual: result.residual, work: result.work, directSeed: result.directSeed,
      scores: Array.from({length: 25}, (_, n) => result.get(String(n)))};
  }));
  fixtures.push({edges, mutes, results});
}
console.log(JSON.stringify(fixtures));
