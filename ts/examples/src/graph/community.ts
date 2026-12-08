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
  maxClusters = 0,
  onProgress?: (progress: number) => void
): CommunityResult {
  const clusterIds = new Uint16Array(nodeCount);
  if (nodeCount <= 1) {
    onProgress?.(1);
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
  onProgress?.(0.08);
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

    onProgress?.(0.15 + ((level + 1) / 4) * 0.55);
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

    // Zero-GC flat CSR coarsening into super-nodes for next Louvain level
    // (eliminates allocating tens of thousands of JS Map instances on 100k+ graphs).
    const nextK = new Float64Array(nextC);
    const rawCounts = new Uint32Array(nextC);
    let totalInter = 0;
    for (let i = 0; i < curN; i++) {
      const ci = cOf[i];
      nextK[ci] += curK[i];
      const s = curStart[i];
      const end = curStart[i + 1];
      let cCount = 0;
      for (let p = s; p < end; p++) {
        if (cOf[curNbr[p]] !== ci) cCount++;
      }
      rawCounts[ci] += cCount;
      totalInter += cCount;
    }

    const rawStart = new Uint32Array(nextC + 1);
    for (let c = 0; c < nextC; c++) rawStart[c + 1] = rawStart[c] + rawCounts[c];
    const rawDst = new Uint32Array(totalInter);
    const rawW = new Float32Array(totalInter);
    const rawCur = rawStart.slice();
    for (let i = 0; i < curN; i++) {
      const ci = cOf[i];
      const s = curStart[i];
      const end = curStart[i + 1];
      let write = rawCur[ci];
      for (let p = s; p < end; p++) {
        const cj = cOf[curNbr[p]];
        if (ci === cj) continue;
        rawDst[write] = cj;
        rawW[write] = curW[p];
        write++;
      }
      rawCur[ci] = write;
    }

    const accW = new Float64Array(nextC);
    const accTouched = new Int32Array(nextC);
    const nextStart = new Uint32Array(nextC + 1);
    const nextNbrTmp = new Uint32Array(totalInter);
    const nextWTmp = new Float32Array(totalInter);
    let outPos = 0;
    for (let c = 0; c < nextC; c++) {
      const rs = rawStart[c];
      const re = rawStart[c + 1];
      let tLen = 0;
      for (let p = rs; p < re; p++) {
        const cj = rawDst[p];
        if (accW[cj] === 0) accTouched[tLen++] = cj;
        accW[cj] += rawW[p];
      }
      for (let t = 0; t < tLen; t++) {
        const cj = accTouched[t];
        nextNbrTmp[outPos] = cj;
        nextWTmp[outPos] = accW[cj];
        accW[cj] = 0;
        outPos++;
      }
      nextStart[c + 1] = outPos;
    }

    curN = nextC;
    curStart = nextStart;
    curNbr = outPos === totalInter ? nextNbrTmp : nextNbrTmp.subarray(0, outPos);
    curW = outPos === totalInter ? nextWTmp : nextWTmp.subarray(0, outPos);
    curK = nextK;
  }

  // Optional cap consolidation when maxClusters > 0 (0 = ∞ preserves all Louvain communities).
  const mergeTarget = new Int32Array(curN);
  for (let c = 0; c < curN; c++) mergeTarget[c] = c;

  if (maxClusters > 0 && curN > maxClusters) {
    onProgress?.(0.75);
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
    const majorSlot = new Int32Array(curN).fill(-1);
    for (let k = 0; k < keepCount; k++) majorSlot[candidates[k]] = k;

    // Group non-major nodes by their Louvain cluster once in flat CSR so multi-hop consolidation
    // runs with zero JS Map allocations.
    const minorCounts = new Uint32Array(curN);
    let totalMinorNodes = 0;
    for (let i = 0; i < nodeCount; i++) {
      if (i === rootIndex) continue;
      if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
      const ci = nodeToCur[i];
      if (majorSlot[ci] === -1) {
        minorCounts[ci]++;
        totalMinorNodes++;
      }
    }
    const minorStart = new Uint32Array(curN + 1);
    for (let c = 0; c < curN; c++) minorStart[c + 1] = minorStart[c] + minorCounts[c];
    const minorNodes = new Uint32Array(totalMinorNodes);
    const minorCur = minorStart.slice();
    for (let i = 0; i < nodeCount; i++) {
      if (i === rootIndex) continue;
      if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
      const ci = nodeToCur[i];
      if (majorSlot[ci] === -1) {
        minorNodes[minorCur[ci]++] = i;
      }
    }

    const majorW = new Float64Array(keepCount);
    const touchedMajors = new Int32Array(keepCount);
    const pendingUpdates = new Int32Array(curN);

    // Up to 3 passes let multi-hop minor communities flow into their strongest coupled major cluster.
    for (let pass = 0; pass < 3; pass++) {
      pendingUpdates.fill(-1);
      let anyUpdated = false;
      for (let c = 0; c < curN; c++) {
        if (majorSlot[mergeTarget[c]] !== -1) continue;
        const ms = minorStart[c];
        const me = minorStart[c + 1];
        if (ms === me) continue;
        let tLen = 0;
        for (let idx = ms; idx < me; idx++) {
          const u = minorNodes[idx];
          const s = start[u];
          const end = start[u + 1];
          for (let p = s; p < end; p++) {
            const cj = mergeTarget[nodeToCur[nbr[p]]];
            const slot = majorSlot[cj];
            if (slot === -1) continue;
            if (majorW[slot] === 0) touchedMajors[tLen++] = slot;
            majorW[slot] += wArr[p];
          }
        }
        if (tLen === 0) continue;
        let bestC = c;
        let bestW = 0;
        for (let t = 0; t < tLen; t++) {
          const slot = touchedMajors[t];
          const cand = candidates[slot];
          const w = majorW[slot];
          majorW[slot] = 0;
          if (w > bestW || (w === bestW && rawCounts[cand] > rawCounts[bestC])) {
            bestW = w;
            bestC = cand;
          }
        }
        if (bestC !== c) {
          pendingUpdates[c] = bestC;
          anyUpdated = true;
        }
      }
      if (!anyUpdated) break;
      for (let c = 0; c < curN; c++) {
        const mapped = pendingUpdates[mergeTarget[c]];
        if (mapped !== -1) mergeTarget[c] = mapped;
      }
    }

    // Fold any remaining disconnected minor components into the smallest kept cluster so maxClusters is strictly honored.
    if (keepCount > 0) {
      const fallbackCluster = candidates[keepCount - 1];
      for (let c = 0; c < curN; c++) {
        if (majorSlot[mergeTarget[c]] === -1) {
          mergeTarget[c] = fallbackCluster;
        }
      }
    }
  }

  onProgress?.(0.9);

  // Rank communities by member count descending using flat TypedArrays (zero Map GC).
  const denseCounts = new Int32Array(curN);
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    denseCounts[mergeTarget[nodeToCur[i]]]++;
  }
  const ranked: number[] = [];
  for (let c = 0; c < curN; c++) {
    if (denseCounts[c] > 0) ranked.push(c);
  }
  ranked.sort((a, b) => denseCounts[b] - denseCounts[a] || a - b);
  const finalRemap = new Int32Array(curN);
  for (let idx = 0; idx < ranked.length; idx++) {
    finalRemap[ranked[idx]] = idx;
  }

  const MAX_CLUSTER_SLOTS = 65_535;
  const clusterCount = Math.max(1, Math.min(ranked.length, MAX_CLUSTER_SLOTS));
  const tailBucket = MAX_CLUSTER_SLOTS - 1;
  const clusterSizes = new Uint32Array(clusterCount);
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    const rawC = finalRemap[mergeTarget[nodeToCur[i]]];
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

  onProgress?.(1);
  return {
    clusterIds,
    clusterCount,
    clusterSizes,
    rootClusterIds: rootBreakdown.rootClusterIds,
    rootClusterShares: rootBreakdown.rootClusterShares,
  };
}
