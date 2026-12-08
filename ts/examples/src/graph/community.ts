// Fast deterministic multi-level Louvain community detection for visual subgraphs.
// Runs in ~3–10ms on 1,000 nodes and ~30–50ms on 15,000 nodes inside the layout worker.
// Excludes root star edges during clustering so the perspective root doesn't collapse
// distinct communities into one giant blob, preserves all detected communities without
// forced consolidation, and records root's weighted neighbor mix across communities.

export interface CommunityResult {
  clusterIds: Uint16Array;
  clusterCount: number;
  clusterSizes: Uint32Array;
  rootClusterIds: Uint16Array;
  rootClusterShares: Float32Array;
}

export interface RootClusterBreakdown {
  primaryCluster: number;
  rootClusterIds: Uint16Array;
  rootClusterShares: Float32Array;
}

export function computeRootClusterShares(
  edges: Uint32Array,
  edgeFlags: Uint8Array,
  rootIndex: number,
  clusterIds: Uint16Array,
  nodeCount: number,
  eligibleMask?: Uint8Array | Uint32Array
): RootClusterBreakdown {
  if (rootIndex < 0 || rootIndex >= nodeCount) {
    return {
      primaryCluster: 0,
      rootClusterIds: new Uint16Array(0),
      rootClusterShares: new Float32Array(0),
    };
  }

  const E = edges.length >>> 1;
  const rootVotes = new Map<number, number>();
  let totalVotes = 0;

  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    let other = -1;
    if (u === rootIndex) other = v;
    else if (v === rootIndex) other = u;
    if (other < 0 || other === rootIndex || other >= nodeCount) continue;
    if (eligibleMask && eligibleMask[other] === 0) continue;
    const c = clusterIds[other];
    const w = (edgeFlags[e] & 1) ? 2 : 1;
    rootVotes.set(c, (rootVotes.get(c) ?? 0) + w);
    totalVotes += w;
  }

  if (totalVotes <= 0 || rootVotes.size === 0) {
    const fallback = clusterIds[rootIndex] ?? 0;
    return {
      primaryCluster: fallback,
      rootClusterIds: new Uint16Array([fallback]),
      rootClusterShares: new Float32Array([1]),
    };
  }

  const rankedVotes = [...rootVotes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const rootClusterIds = new Uint16Array(rankedVotes.length);
  const rootClusterShares = new Float32Array(rankedVotes.length);
  for (let i = 0; i < rankedVotes.length; i++) {
    rootClusterIds[i] = rankedVotes[i][0];
    rootClusterShares[i] = rankedVotes[i][1] / totalVotes;
  }

  return {
    primaryCluster: rankedVotes[0][0],
    rootClusterIds,
    rootClusterShares,
  };
}

export function detectCommunities(
  nodeCount: number,
  edges: Uint32Array,
  edgeFlags: Uint8Array,
  rootIndex: number,
  resolution = 1.12,
  maxClusters = 0
): CommunityResult {
  const clusterIds = new Uint16Array(nodeCount);
  if (nodeCount <= 1) {
    return {
      clusterIds,
      clusterCount: nodeCount > 0 ? 1 : 0,
      clusterSizes: nodeCount > 0 ? new Uint32Array([nodeCount]) : new Uint32Array(0),
      rootClusterIds: nodeCount > 0 ? new Uint16Array([0]) : new Uint16Array(0),
      rootClusterShares: nodeCount > 0 ? new Float32Array([1]) : new Float32Array(0),
    };
  }

  const E = edges.length >>> 1;
  const rawDeg = new Uint32Array(nodeCount);
  const hasRootEdge = new Uint8Array(nodeCount);
  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u === v || u >= nodeCount || v >= nodeCount) continue;
    if (u === rootIndex) {
      hasRootEdge[v] = 1;
      continue;
    }
    if (v === rootIndex) {
      hasRootEdge[u] = 1;
      continue;
    }
    rawDeg[u]++;
    rawDeg[v]++;
  }

  const start = new Uint32Array(nodeCount + 1);
  for (let i = 0; i < nodeCount; i++) start[i + 1] = start[i] + rawDeg[i];

  const nbr = new Uint32Array(start[nodeCount]);
  const wArr = new Float32Array(start[nodeCount]);
  const cur = start.slice();
  const kNode = new Float64Array(nodeCount);
  let twoM = 0;

  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u === v || u === rootIndex || v === rootIndex || u >= nodeCount || v >= nodeCount) continue;
    const isMutual = (edgeFlags[e] & 1) !== 0;
    // Mutual edges carry stronger community signal; gentle hub attenuation prevents
    // global celebrity accounts from merging otherwise distinct clusters.
    const w = (isMutual ? 2.5 : 1.0) / Math.pow(Math.max(1, rawDeg[u] * rawDeg[v]), 0.18);
    nbr[cur[u]] = v;
    wArr[cur[u]] = w;
    cur[u]++;
    nbr[cur[v]] = u;
    wArr[cur[v]] = w;
    cur[v]++;
    kNode[u] += w;
    kNode[v] += w;
    twoM += 2 * w;
  }

  if (twoM <= 0) {
    return {
      clusterIds,
      clusterCount: 1,
      clusterSizes: new Uint32Array([nodeCount]),
      rootClusterIds: new Uint16Array([0]),
      rootClusterShares: new Float32Array([1]),
    };
  }

  let curN = nodeCount;
  let curStart = start;
  let curNbr = nbr;
  let curW = wArr;
  let curK = kNode;
  const nodeToCur = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) nodeToCur[i] = i;

  const invTwoM = 1 / twoM;
  for (let level = 0; level < 4; level++) {
    const cOf = new Int32Array(curN);
    const sigmaTot = new Float64Array(curN);
    for (let i = 0; i < curN; i++) {
      cOf[i] = i;
      sigmaTot[i] = curK[i];
    }

    const commW = new Float64Array(curN);
    const touched = new Int32Array(curN);
    let anyMoved = false;

    for (let pass = 0; pass < 16; pass++) {
      let moved = 0;
      for (let i = 0; i < curN; i++) {
        const s = curStart[i];
        const end = curStart[i + 1];
        if (s === end) continue;
        const ki = curK[i];
        const origC = cOf[i];
        sigmaTot[origC] -= ki;

        let tLen = 0;
        for (let p = s; p < end; p++) {
          const j = curNbr[p];
          if (j === i) continue;
          const cj = cOf[j];
          if (commW[cj] === 0) touched[tLen++] = cj;
          commW[cj] += curW[p];
        }

        let bestC = origC;
        let bestGain = commW[origC] - resolution * sigmaTot[origC] * ki * invTwoM;
        for (let t = 0; t < tLen; t++) {
          const c = touched[t];
          const gain = commW[c] - resolution * sigmaTot[c] * ki * invTwoM;
          if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && c < bestC)) {
            bestGain = gain;
            bestC = c;
          }
        }
        for (let t = 0; t < tLen; t++) commW[touched[t]] = 0;

        cOf[i] = bestC;
        sigmaTot[bestC] += ki;
        if (bestC !== origC) {
          moved++;
          anyMoved = true;
        }
      }
      if (moved === 0) break;
    }

    if (!anyMoved) break;

    const remap = new Int32Array(curN).fill(-1);
    let nextC = 0;
    for (let i = 0; i < curN; i++) {
      const c = cOf[i];
      if (remap[c] === -1) remap[c] = nextC++;
      cOf[i] = remap[c];
    }
    for (let i = 0; i < nodeCount; i++) {
      nodeToCur[i] = cOf[nodeToCur[i]];
    }
    if (nextC >= curN) break;

    // Coarsen communities into super-nodes for next Louvain level
    const superMaps = Array.from({ length: nextC }, () => new Map<number, number>());
    const nextK = new Float64Array(nextC);
    for (let i = 0; i < curN; i++) {
      const ci = cOf[i];
      nextK[ci] += curK[i];
      const s = curStart[i];
      const end = curStart[i + 1];
      for (let p = s; p < end; p++) {
        const cj = cOf[curNbr[p]];
        if (ci === cj) continue;
        superMaps[ci].set(cj, (superMaps[ci].get(cj) ?? 0) + curW[p]);
      }
    }

    const nextStart = new Uint32Array(nextC + 1);
    for (let c = 0; c < nextC; c++) nextStart[c + 1] = nextStart[c] + superMaps[c].size;
    const nextNbr = new Uint32Array(nextStart[nextC]);
    const nextW = new Float32Array(nextStart[nextC]);
    let pos = 0;
    for (let c = 0; c < nextC; c++) {
      for (const [cj, w] of superMaps[c]) {
        nextNbr[pos] = cj;
        nextW[pos] = w;
        pos++;
      }
    }

    curN = nextC;
    curStart = nextStart;
    curNbr = nextNbr;
    curW = nextW;
    curK = nextK;
  }

  // Optional cap consolidation when maxClusters > 0 (0 = ∞ preserves all Louvain communities).
  const mergeTarget = new Int32Array(curN);
  for (let c = 0; c < curN; c++) mergeTarget[c] = c;

  if (maxClusters > 0 && curN > maxClusters) {
    const rawCounts = new Int32Array(curN);
    for (let i = 0; i < nodeCount; i++) {
      if (i === rootIndex) continue;
      if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
      rawCounts[nodeToCur[i]]++;
    }
    const candidates: number[] = [];
    for (let c = 0; c < curN; c++) {
      if (rawCounts[c] > 0) candidates.push(c);
    }
    candidates.sort((a, b) => rawCounts[b] - rawCounts[a] || a - b);
    const keepCount = Math.min(maxClusters, candidates.length);
    const isMajor = new Uint8Array(curN);
    for (let k = 0; k < keepCount; k++) isMajor[candidates[k]] = 1;

    // Up to 3 passes let multi-hop minor communities flow into their strongest coupled major cluster.
    for (let pass = 0; pass < 3; pass++) {
      const coupling = new Map<number, Map<number, number>>();
      for (let i = 0; i < nodeCount; i++) {
        if (i === rootIndex) continue;
        if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
        const ci = mergeTarget[nodeToCur[i]];
        if (isMajor[ci]) continue;
        const s = start[i];
        const end = start[i + 1];
        for (let p = s; p < end; p++) {
          const cj = mergeTarget[nodeToCur[nbr[p]]];
          if (cj === ci || !isMajor[cj]) continue;
          let m = coupling.get(ci);
          if (!m) {
            m = new Map();
            coupling.set(ci, m);
          }
          m.set(cj, (m.get(cj) ?? 0) + wArr[p]);
        }
      }
      if (coupling.size === 0) break;
      const updates = new Map<number, number>();
      for (const [minorC, targets] of coupling) {
        let bestC = minorC;
        let bestW = 0;
        for (const [cand, w] of targets) {
          if (w > bestW || (w === bestW && rawCounts[cand] > rawCounts[bestC])) {
            bestW = w;
            bestC = cand;
          }
        }
        updates.set(minorC, bestC);
      }
      for (let c = 0; c < curN; c++) {
        const mapped = updates.get(mergeTarget[c]);
        if (mapped !== undefined) mergeTarget[c] = mapped;
      }
    }

    // Fold any remaining disconnected minor components into the smallest kept cluster so maxClusters is strictly honored.
    if (keepCount > 0) {
      const fallbackCluster = candidates[keepCount - 1];
      for (let c = 0; c < curN; c++) {
        if (!isMajor[mergeTarget[c]]) {
          mergeTarget[c] = fallbackCluster;
        }
      }
    }
  }

  // Rank communities by member count descending.
  // Direct leaves connected *only* to root (rawDeg === 0 && hasRootEdge === 1) inherit root's
  // resolved community afterward so they don't spawn artificial 1-node communities.
  const counts = new Map<number, number>();
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    const c = mergeTarget[nodeToCur[i]];
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const finalRemap = new Map<number, number>();
  for (let idx = 0; idx < ranked.length; idx++) {
    finalRemap.set(ranked[idx][0], idx);
  }

  const MAX_CLUSTER_SLOTS = 65_535;
  const clusterCount = Math.max(1, Math.min(ranked.length, MAX_CLUSTER_SLOTS));
  const tailBucket = MAX_CLUSTER_SLOTS - 1;
  const clusterSizes = new Uint32Array(clusterCount);
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    const rawC = finalRemap.get(mergeTarget[nodeToCur[i]]) ?? 0;
    const finalC = rawC < MAX_CLUSTER_SLOTS ? rawC : tailBucket;
    clusterIds[i] = finalC;
    clusterSizes[finalC]++;
  }

  // Place root (and any root-only leaf neighbors) in the cluster with the most weighted direct
  // neighbor votes, while preserving root's full community breakdown for visualization.
  const rootBreakdown = computeRootClusterShares(
    edges,
    edgeFlags,
    rootIndex,
    clusterIds,
    nodeCount,
    rawDeg
  );
  const bestRootC = rootBreakdown.primaryCluster < clusterCount ? rootBreakdown.primaryCluster : 0;
  if (rootIndex >= 0 && rootIndex < nodeCount) {
    clusterIds[rootIndex] = bestRootC;
    clusterSizes[bestRootC]++;
  }
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) {
      clusterIds[i] = bestRootC;
      clusterSizes[bestRootC]++;
    }
  }

  return {
    clusterIds,
    clusterCount,
    clusterSizes,
    rootClusterIds: rootBreakdown.rootClusterIds,
    rootClusterShares: rootBreakdown.rootClusterShares,
  };
}
