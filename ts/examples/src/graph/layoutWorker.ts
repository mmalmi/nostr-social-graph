/// <reference lib="webworker" />

// Dedicated Web Worker running fast Louvain community detection + a zero-GC
// 3D / 2D Barnes-Hut force-directed layout with cluster-separating springs.
// Uses pre-allocated flat TypedArrays for the Octree/Quadtree so 500–15,000 nodes
// settle into distinct organic communities without ever touching the UI thread.

import { detectCommunities } from "./community";

export type LayoutWorkerIn =
  | {
      type: "start";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      maxClusters?: number;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
    }
  | {
      type: "patch";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      maxClusters?: number;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
      seedPositions: Float32Array;
      clusterIds: Uint16Array;
      clusterCount: number;
      clusterSizes: Uint32Array;
      pinnedMask: Uint8Array;
      hasChanges: boolean;
    }
  | { type: "setMode"; is3D: boolean }
  | { type: "setMaxClusters"; maxClusters: number }
  | { type: "setPaused"; paused: boolean }
  | { type: "reheat" }
  | { type: "stop" };

export type LayoutWorkerOut =
  | {
      type: "progress";
      runId: number;
      stage: string;
      progress: number;
    }
  | {
      type: "clusters";
      runId: number;
      clusterIds: Uint16Array;
      clusterCount: number;
      clusterSizes: Uint32Array;
      rootClusterIds: Uint16Array;
      rootClusterShares: Float32Array;
    }
  | {
      type: "positions";
      runId: number;
      positions: Float32Array;
      alpha: number;
      settled: boolean;
    };

let runId = 0;
let N = 0;
let rootIdx = 0;
let is3D = false;
let paused = false;
let alpha = 0;
let layoutScale = 1;

let posX = new Float32Array(0);
let posY = new Float32Array(0);
let posZ = new Float32Array(0);
let velX = new Float32Array(0);
let velY = new Float32Array(0);
let velZ = new Float32Array(0);
let repX = new Float32Array(0);
let repY = new Float32Array(0);
let repZ = new Float32Array(0);
let tickCount = 0;
let nodeWeight = new Float32Array(0);
let nodeDegree = new Uint32Array(0);
let clusterIds: Uint16Array = new Uint16Array(0);
let clusterCount = 0;
let maxClustersLimit = 0;
let majorClusterCount = 0;
let rootClusterId = 0;
let clusterToSlot = new Int32Array(0);
let lastClusterSizes: Uint32Array = new Uint32Array(0);
let lastRootShareIds: Uint16Array = new Uint16Array(0);
let lastRootShares: Float32Array = new Float32Array(0);
let lastDistances: Uint8Array = new Uint8Array(0);
let lastFollowerCounts: Uint32Array = new Uint32Array(0);
let edges: Uint32Array = new Uint32Array(0);
let edgeFlags: Uint8Array = new Uint8Array(0);
let pinnedMask: Uint8Array | null = null;

// Dynamic per-tick cluster centroid buffers (slot 0 is root's primary community)
const MAX_SECTOR_CLUSTERS = 256;
let cBufCap = 0;
let cSumX = new Float64Array(0);
let cSumY = new Float64Array(0);
let cSumZ = new Float64Array(0);
let cCnt = new Uint32Array(0);
let cPushX = new Float64Array(0);
let cPushY = new Float64Array(0);
let cPushZ = new Float64Array(0);
let slotRadius = new Float32Array(0);

function ensureClusterBuffers(capacity: number): void {
  if (capacity <= cBufCap) return;
  cBufCap = capacity;
  cSumX = new Float64Array(capacity);
  cSumY = new Float64Array(capacity);
  cSumZ = new Float64Array(capacity);
  cCnt = new Uint32Array(capacity);
  cPushX = new Float64Array(capacity);
  cPushY = new Float64Array(capacity);
  cPushZ = new Float64Array(capacity);
  slotRadius = new Float32Array(capacity);
}

function hashUnit(seed: number): number {
  let h = Math.imul(seed ^ 0x9e3779b1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (((h ^ (h >>> 16)) >>> 0) + 0.5) / 4294967296;
}

function buildClusterSlots(
  sizes: Uint32Array,
  rootShareIds?: Uint16Array,
  rootShares?: Float32Array
): { slotOrder: number[] } {
  rootClusterId = rootIdx >= 0 && rootIdx < clusterIds.length ? clusterIds[rootIdx] : 0;
  const totalSlots = Math.max(clusterCount, rootClusterId + 1);
  clusterToSlot = new Int32Array(totalSlots).fill(-1);

  const rootShareMap = new Map<number, number>();
  if (rootShareIds && rootShares) {
    for (let i = 0; i < rootShareIds.length; i++) {
      rootShareMap.set(rootShareIds[i], rootShares[i]);
    }
  }

  const otherCandidates: number[] = [];
  for (let c = 0; c < clusterCount; c++) {
    if (c === rootClusterId) continue;
    if ((sizes[c] ?? 0) >= 5) otherCandidates.push(c);
  }
  otherCandidates.sort((a, b) => (sizes[b] ?? 0) - (sizes[a] ?? 0) || a - b);

  const slotOrder: number[] = [];
  if (clusterCount > 0) {
    slotOrder.push(rootClusterId);
    for (let i = 0; i < otherCandidates.length && slotOrder.length < MAX_SECTOR_CLUSTERS; i++) {
      slotOrder.push(otherCandidates[i]);
    }
  }

  majorClusterCount = slotOrder.length;
  ensureClusterBuffers(Math.max(1, majorClusterCount));
  for (let s = 0; s < majorClusterCount; s++) {
    clusterToSlot[slotOrder[s]] = s;
  }

  const maxSpread = 95 * Math.pow(layoutScale, 0.52);
  for (let s = 0; s < majorClusterCount; s++) {
    const cSize = Math.max(1, sizes[slotOrder[s]] ?? 1);
    slotRadius[s] = Math.min(maxSpread, 20 + Math.sqrt(cSize) * 3.0);
  }

  return { slotOrder };
}

/**
 * Coarse-to-fine organic community network layout (LinLog-inspired force-directed solver on the
 * real inter-cluster affinity backbone). Replaces artificial sphere/disk placement so strongly
 * connected communities organically form continents, bridges, and distinct archipelagos in 2D/3D.
 */
function solveOrganicClusterLayout(
  slotOrder: number[],
  sizes: Uint32Array
): { sectorX: Float32Array; sectorY: Float32Array; sectorZ: Float32Array } {
  const M = slotOrder.length;
  const sectorX = new Float32Array(Math.max(1, M));
  const sectorY = new Float32Array(Math.max(1, M));
  const sectorZ = new Float32Array(Math.max(1, M));
  if (M <= 1) return { sectorX, sectorY, sectorZ };

  const slotLen = clusterToSlot.length;
  const pairW = new Map<number, number>();
  const crossK = new Float64Array(M);
  const edgeCount = edges.length >>> 1;
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u >= N || v >= N || u === v) continue;
    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu === cv || cu >= slotLen || cv >= slotLen) continue;
    const su = clusterToSlot[cu];
    const sv = clusterToSlot[cv];
    if (su < 0 || sv < 0 || su === sv) continue;
    const a = su < sv ? su : sv;
    const b = su < sv ? sv : su;
    const isRootEdge = u === rootIdx || v === rootIdx;
    const baseW = (edgeFlags[e] & 1) ? 2.5 : 1.0;
    const w = isRootEdge ? baseW * 0.35 : baseW;
    const key = a * M + b;
    pairW.set(key, (pairW.get(key) ?? 0) + w);
    crossK[a] += w;
    crossK[b] += w;
  }

  // Extract strong normalized-affinity backbone (top-K affinities per cluster) so dense weak noise
  // edges don't pull unrelated continents into a uniform ball.
  const adj: Array<Array<{ to: number; aff: number }>> = Array.from({ length: M }, () => []);
  for (const [key, w] of pairW) {
    const a = Math.floor(key / M);
    const b = key % M;
    const aff = w / Math.sqrt(Math.max(1, crossK[a] * crossK[b]));
    adj[a].push({ to: b, aff });
    adj[b].push({ to: a, aff });
  }

  const backboneMap = new Map<number, number>();
  const maxNeighborsPerCluster = M <= 12 ? 3 : M <= 32 ? 3 : 4;
  let maxAff = 0;
  for (let s = 0; s < M; s++) {
    const list = adj[s];
    if (list.length === 0) continue;
    list.sort((x, y) => y.aff - x.aff || x.to - y.to);
    const topAff = list[0].aff;
    for (let k = 0; k < list.length && k < maxNeighborsPerCluster + 2; k++) {
      if (k >= maxNeighborsPerCluster && list[k].aff < topAff * 0.62) break;
      const other = list[k].to;
      const a = s < other ? s : other;
      const b = s < other ? other : s;
      const key = a * M + b;
      const prev = backboneMap.get(key) ?? 0;
      if (list[k].aff > prev) backboneMap.set(key, list[k].aff);
      if (list[k].aff > maxAff) maxAff = list[k].aff;
    }
  }

  const bU = new Int32Array(backboneMap.size);
  const bV = new Int32Array(backboneMap.size);
  const bNormAff = new Float32Array(backboneMap.size);
  const bAdj: Array<Array<{ to: number; normAff: number }>> = Array.from({ length: M }, () => []);
  let bi = 0;
  const invMaxAff = maxAff > 0 ? 1 / maxAff : 1;
  for (const [key, aff] of backboneMap) {
    const a = Math.floor(key / M);
    const b = key % M;
    const norm = Math.max(0.15, Math.min(1.0, aff * invMaxAff));
    bU[bi] = a;
    bV[bi] = b;
    bNormAff[bi] = norm;
    bAdj[a].push({ to: b, normAff: norm });
    bAdj[b].push({ to: a, normAff: norm });
    bi++;
  }

  // Deterministic affinity-BFS tree seed (breaks circular/spherical symmetry cleanly)
  const visited = new Uint8Array(M);
  const sx = new Float64Array(M);
  const sy = new Float64Array(M);
  const sz = new Float64Array(M);
  const vx = new Float64Array(M);
  const vy = new Float64Array(M);
  const vz = new Float64Array(M);
  const mass = new Float64Array(M);
  let sumSqrtMass = 0;
  let sumRadius = 0;
  for (let s = 0; s < M; s++) {
    const sm = Math.sqrt(Math.max(6, sizes[slotOrder[s]] ?? 6));
    mass[s] = sm;
    sumSqrtMass += sm;
    sumRadius += slotRadius[s];
  }
  const meanSqrtMass = sumSqrtMass > 0 ? sumSqrtMass / M : 1;
  const avgRadius = sumRadius > 0 ? sumRadius / M : 60;
  for (let s = 0; s < M; s++) {
    mass[s] /= meanSqrtMass;
  }

  const queue = new Int32Array(M);
  let componentIdx = 0;
  for (let startS = 0; startS < M; startS++) {
    if (visited[startS]) continue;
    let head = 0;
    let tail = 0;
    visited[startS] = 1;
    queue[tail++] = startS;
    if (componentIdx > 0) {
      const ang = hashUnit(startS * 31 + 7) * Math.PI * 2;
      const dist = (260 + componentIdx * 90) * layoutScale;
      sx[startS] = Math.cos(ang) * dist;
      sy[startS] = Math.sin(ang) * dist;
      sz[startS] = is3D ? (hashUnit(startS * 53 + 11) * 2 - 1) * dist * 0.7 : 0;
    }
    componentIdx++;

    while (head < tail) {
      const cur = queue[head++];
      const nbs = bAdj[cur];
      nbs.sort((x, y) => y.normAff - x.normAff || x.to - y.to);
      for (let k = 0; k < nbs.length; k++) {
        const nxt = nbs[k].to;
        if (visited[nxt]) continue;
        visited[nxt] = 1;
        const step = (slotRadius[cur] + slotRadius[nxt]) * 1.45;
        const theta = hashUnit(nxt * 97 + cur * 13 + 3) * Math.PI * 2;
        if (is3D) {
          const zDir = hashUnit(nxt * 193 + cur * 29 + 5) * 2 - 1;
          const xyR = Math.sqrt(Math.max(0, 1 - zDir * zDir));
          sx[nxt] = sx[cur] + Math.cos(theta) * xyR * step;
          sy[nxt] = sy[cur] + Math.sin(theta) * xyR * step;
          sz[nxt] = sz[cur] + zDir * step;
        } else {
          sx[nxt] = sx[cur] + Math.cos(theta) * step;
          sy[nxt] = sy[cur] + Math.sin(theta) * step;
          sz[nxt] = 0;
        }
        queue[tail++] = nxt;
      }
    }
  }

  // Run LinLog-style force-directed layout on the M super-nodes:
  // ~1/dist far repulsion + affinity-weighted backbone springs + soft non-overlap + light centering
  const ticks = 220;
  const repScale = (is3D ? 0.52 : 0.42) * avgRadius * avgRadius;
  const attractBase = is3D ? 0.068 : 0.062;
  const gravityK = 0.0042;
  const damping = 0.80;

  for (let tick = 0; tick < ticks; tick++) {
    const temp = 1 - tick / ticks;
    const stepAlpha = 0.08 + 0.92 * temp * temp;
    const maxV = (45 + 140 * temp) * layoutScale;

    // 1. All-pairs LinLog repulsion + soft non-overlap
    for (let a = 0; a < M; a++) {
      const ax = sx[a];
      const ay = sy[a];
      const az = sz[a];
      const ma = mass[a];
      const ra = slotRadius[a];
      for (let b = a + 1; b < M; b++) {
        let dx = ax - sx[b];
        let dy = ay - sy[b];
        let dz = is3D ? az - sz[b] : 0;
        let distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < 1e-4) {
          dx = (hashUnit(a * 71 + b * 17 + tick) - 0.5) * 4;
          dy = (hashUnit(a * 37 + b * 59 + tick) - 0.5) * 4;
          dz = is3D ? (hashUnit(a * 11 + b * 83 + tick) - 0.5) * 4 : 0;
          distSq = dx * dx + dy * dy + dz * dz + 1;
        }
        const dist = Math.sqrt(distSq);
        const minTouch = (ra + slotRadius[b]) * 1.18;
        // Soft inverse-distance (LinLog) repulsion preserves continent/valley separation
        let f = (repScale * Math.sqrt(ma * mass[b])) / (distSq + minTouch * minTouch * 0.35);
        if (dist < minTouch) {
          f += ((minTouch - dist) / dist) * 0.36;
        }
        const fx = dx * f * stepAlpha;
        const fy = dy * f * stepAlpha;
        const fz = dz * f * stepAlpha;
        vx[a] += fx;
        vy[a] += fy;
        vx[b] -= fx;
        vy[b] -= fy;
        if (is3D) {
          vz[a] += fz;
          vz[b] -= fz;
        }
      }
    }

    // 2. Strong affinity backbone springs
    for (let e = 0; e < bi; e++) {
      const a = bU[e];
      const b = bV[e];
      const norm = bNormAff[e];
      const dx = sx[b] - sx[a];
      const dy = sy[b] - sy[a];
      const dz = is3D ? sz[b] - sz[a] : 0;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz + 1);
      const rest = (slotRadius[a] + slotRadius[b]) * (1.08 + 1.15 * (1 - norm));
      const k = attractBase * Math.pow(norm, 1.35) * stepAlpha;
      const pull = ((dist - rest) / dist) * k;
      const fx = dx * pull;
      const fy = dy * pull;
      const fz = dz * pull;
      vx[a] += fx;
      vy[a] += fy;
      vx[b] -= fx;
      vy[b] -= fy;
      if (is3D) {
        vz[a] += fz;
        vz[b] -= fz;
      }
    }

    // 3. Minimal centering gravity + integrate
    for (let s = 0; s < M; s++) {
      let nvx = (vx[s] - sx[s] * gravityK * stepAlpha) * damping;
      let nvy = (vy[s] - sy[s] * gravityK * stepAlpha) * damping;
      let nvz = is3D ? (vz[s] - sz[s] * gravityK * stepAlpha) * damping : 0;
      const spSq = nvx * nvx + nvy * nvy + nvz * nvz;
      if (spSq > maxV * maxV) {
        const sc = maxV / Math.sqrt(spSq);
        nvx *= sc;
        nvy *= sc;
        nvz *= sc;
      }
      vx[s] = nvx;
      vy[s] = nvy;
      vz[s] = nvz;
      sx[s] += nvx;
      sy[s] += nvy;
      sz[s] = is3D ? sz[s] + nvz : 0;
    }
  }

  // Center the organic network's mass at (0, 0, 0) and isotropically fit to the natural viewport
  // world radius without distorting its organic continent/archipelago silhouette.
  let totalM = 0;
  let meanX = 0;
  let meanY = 0;
  let meanZ = 0;
  for (let s = 0; s < M; s++) {
    const w = Math.max(1, sizes[slotOrder[s]] ?? 1);
    meanX += sx[s] * w;
    meanY += sy[s] * w;
    meanZ += sz[s] * w;
    totalM += w;
  }
  if (totalM > 0) {
    meanX /= totalM;
    meanY /= totalM;
    meanZ /= totalM;
  }
  const extents = new Float64Array(M);
  let maxExtent = 1;
  for (let s = 0; s < M; s++) {
    const cx = sx[s] - meanX;
    const cy = sy[s] - meanY;
    const cz = is3D ? sz[s] - meanZ : 0;
    const ext = Math.hypot(cx, cy, cz) + slotRadius[s];
    extents[s] = ext;
    if (ext > maxExtent) maxExtent = ext;
  }
  const sortedExt = Array.from(extents).sort((a, b) => a - b);
  const p95Ext = sortedExt[Math.min(M - 1, Math.floor(M * 0.95))] || maxExtent;
  const refExtent = Math.min(maxExtent, p95Ext * 1.18);
  const targetExtent = (is3D ? 225 : 242) * layoutScale;
  let fitScale = 1;
  if (refExtent > targetExtent) {
    fitScale = Math.max(0.35, targetExtent / refExtent);
  } else if (refExtent < targetExtent * 0.62 && refExtent > 1) {
    fitScale = Math.min(1.45, (targetExtent * 0.72) / refExtent);
  }
  if (fitScale < 0.95) {
    const rScale = Math.max(0.68, Math.sqrt(fitScale));
    for (let s = 0; s < M; s++) {
      slotRadius[s] = Math.max(18, slotRadius[s] * rScale);
    }
  }
  for (let s = 0; s < M; s++) {
    sectorX[s] = (sx[s] - meanX) * fitScale;
    sectorY[s] = (sy[s] - meanY) * fitScale;
    sectorZ[s] = is3D ? (sz[s] - meanZ) * fitScale : 0;
  }

  return { sectorX, sectorY, sectorZ };
}

// Reusable O(N) Particle-Mesh density grid for large graphs (N > 8,000):
// ~80x faster than building a 350k-node Barnes-Hut Octree while preserving the
// exact same smooth inter-cluster and intra-cluster organic constellation shape.
const MAX_GRID_CELLS = 1728; // max(32*32 = 1024 in 2D, 12*12*12 = 1728 in 3D)
const gMass = new Float64Array(MAX_GRID_CELLS);
const gSumX = new Float64Array(MAX_GRID_CELLS);
const gSumY = new Float64Array(MAX_GRID_CELLS);
const gSumZ = new Float64Array(MAX_GRID_CELLS);
const gComX = new Float32Array(MAX_GRID_CELLS);
const gComY = new Float32Array(MAX_GRID_CELLS);
const gComZ = new Float32Array(MAX_GRID_CELLS);
const gFx = new Float32Array(MAX_GRID_CELLS);
const gFy = new Float32Array(MAX_GRID_CELLS);
const gFz = new Float32Array(MAX_GRID_CELLS);
const gActive = new Int32Array(MAX_GRID_CELLS);
let nodeCell = new Uint16Array(0);

// Flat Octree pool (reused every tick for N <= 8,000 -> zero GC allocations).
let maxTreeNodes = 0;
let tCX = new Float32Array(0);
let tCY = new Float32Array(0);
let tCZ = new Float32Array(0);
let tHalf = new Float32Array(0);
let tMass = new Float32Array(0);
let tCOMX = new Float32Array(0);
let tCOMY = new Float32Array(0);
let tCOMZ = new Float32Array(0);
let tBody = new Int32Array(0); // >=0 leaf body index, -1 empty, -2 internal
let tChild = new Int32Array(0); // 8 children per tree node
let tCount = 0;

let timerId: ReturnType<typeof setTimeout> | null = null;
let lastEmitMs = 0;

function ensureTreePool(capacity: number): void {
  if (capacity <= maxTreeNodes) return;
  maxTreeNodes = capacity;
  tCX = new Float32Array(capacity);
  tCY = new Float32Array(capacity);
  tCZ = new Float32Array(capacity);
  tHalf = new Float32Array(capacity);
  tMass = new Float32Array(capacity);
  tCOMX = new Float32Array(capacity);
  tCOMY = new Float32Array(capacity);
  tCOMZ = new Float32Array(capacity);
  tBody = new Int32Array(capacity);
  tChild = new Int32Array(capacity * 8);
}

function allocTreeNode(cx: number, cy: number, cz: number, half: number): number {
  if (tCount >= maxTreeNodes) return -1;
  const idx = tCount++;
  tCX[idx] = cx;
  tCY[idx] = cy;
  tCZ[idx] = cz;
  tHalf[idx] = half;
  tMass[idx] = 0;
  tCOMX[idx] = 0;
  tCOMY[idx] = 0;
  tCOMZ[idx] = 0;
  tBody[idx] = -1;
  const base = idx * 8;
  tChild[base] = -1;
  tChild[base + 1] = -1;
  tChild[base + 2] = -1;
  tChild[base + 3] = -1;
  tChild[base + 4] = -1;
  tChild[base + 5] = -1;
  tChild[base + 6] = -1;
  tChild[base + 7] = -1;
  return idx;
}

function octantOf(nodeIdx: number, x: number, y: number, z: number): number {
  let oct = 0;
  if (x >= tCX[nodeIdx]) oct |= 1;
  if (y >= tCY[nodeIdx]) oct |= 2;
  if (is3D && z >= tCZ[nodeIdx]) oct |= 4;
  return oct;
}

function insertBody(rootNode: number, body: number): void {
  const bx = posX[body];
  const by = posY[body];
  const bz = is3D ? posZ[body] : 0;
  const bw = nodeWeight[body];

  let cur = rootNode;
  let depth = 0;
  while (depth < 20) {
    const existing = tBody[cur];
    if (existing === -1) {
      tBody[cur] = body;
      tMass[cur] = bw;
      tCOMX[cur] = bx;
      tCOMY[cur] = by;
      tCOMZ[cur] = bz;
      return;
    }

    if (existing >= 0) {
      tBody[cur] = -2;
      const oldBody = existing;
      const ox = posX[oldBody];
      const oy = posY[oldBody];
      const oz = is3D ? posZ[oldBody] : 0;
      const half = tHalf[cur] * 0.5;
      if (half < 1e-3) {
        const newM = tMass[cur] + bw;
        tCOMX[cur] = (tCOMX[cur] * tMass[cur] + bx * bw) / newM;
        tCOMY[cur] = (tCOMY[cur] * tMass[cur] + by * bw) / newM;
        tCOMZ[cur] = (tCOMZ[cur] * tMass[cur] + bz * bw) / newM;
        tMass[cur] = newM;
        return;
      }

      const oldOct = octantOf(cur, ox, oy, oz);
      const oldChild = allocTreeNode(
        tCX[cur] + (oldOct & 1 ? half : -half),
        tCY[cur] + (oldOct & 2 ? half : -half),
        is3D ? tCZ[cur] + (oldOct & 4 ? half : -half) : 0,
        half
      );
      if (oldChild === -1) return;
      tChild[cur * 8 + oldOct] = oldChild;
      tBody[oldChild] = oldBody;
      const ow = nodeWeight[oldBody];
      tMass[oldChild] = ow;
      tCOMX[oldChild] = ox;
      tCOMY[oldChild] = oy;
      tCOMZ[oldChild] = oz;
    }

    const prevM = tMass[cur];
    const nextM = prevM + bw;
    tCOMX[cur] = (tCOMX[cur] * prevM + bx * bw) / nextM;
    tCOMY[cur] = (tCOMY[cur] * prevM + by * bw) / nextM;
    tCOMZ[cur] = (tCOMZ[cur] * prevM + bz * bw) / nextM;
    tMass[cur] = nextM;

    const oct = octantOf(cur, bx, by, bz);
    const slot = cur * 8 + oct;
    let next = tChild[slot];
    if (next === -1) {
      const half = tHalf[cur] * 0.5;
      next = allocTreeNode(
        tCX[cur] + (oct & 1 ? half : -half),
        tCY[cur] + (oct & 2 ? half : -half),
        is3D ? tCZ[cur] + (oct & 4 ? half : -half) : 0,
        half
      );
      if (next === -1) return;
      tChild[slot] = next;
    }
    cur = next;
    depth++;
  }
}

const stack = new Int32Array(256);

function computeBarnesHutRepulsion(thetaSq: number, repulsionStrength: number): void {
  if (N <= 1) return;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < N; i++) {
    const x = posX[i], y = posY[i], z = is3D ? posZ[i] : 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = is3D ? (minZ + maxZ) * 0.5 : 0;
  const span = Math.max(maxX - minX, maxY - minY, is3D ? maxZ - minZ : 0, 10);
  const half = span * 0.52;

  ensureTreePool(Math.min(350_000, Math.max(4096, N * 4)));
  tCount = 0;
  const rootTree = allocTreeNode(cx, cy, cz, half);
  for (let i = 0; i < N; i++) {
    insertBody(rootTree, i);
  }

  const childLimit = is3D ? 8 : 4;
  const softening = 18.0;

  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      repX[i] = 0;
      repY[i] = 0;
      repZ[i] = 0;
      continue;
    }
    const bx = posX[i];
    const by = posY[i];
    const bz = is3D ? posZ[i] : 0;
    let fx = 0, fy = 0, fz = 0;

    let sp = 0;
    stack[sp++] = rootTree;

    while (sp > 0) {
      const node = stack[--sp];
      const m = tMass[node];
      if (m <= 0) continue;
      const leafBody = tBody[node];
      if (leafBody === i) continue;

      const dx = bx - tCOMX[node];
      const dy = by - tCOMY[node];
      const dz = is3D ? bz - tCOMZ[node] : 0;
      const distSq = dx * dx + dy * dy + dz * dz + softening;
      const size = tHalf[node] * 2;

      if (leafBody >= 0 || size * size < thetaSq * distSq) {
        const invDist = 1 / Math.sqrt(distSq);
        const force = (repulsionStrength * m * invDist) / distSq;
        fx += dx * force;
        fy += dy * force;
        if (is3D) fz += dz * force;
      } else {
        const base = node * 8;
        for (let c = 0; c < childLimit; c++) {
          const ch = tChild[base + c];
          if (ch !== -1 && sp < 255) stack[sp++] = ch;
        }
      }
    }

    repX[i] = fx;
    repY[i] = fy;
    repZ[i] = is3D ? fz : 0;
  }
}

function initializeClusterPositions(
  distances: Uint8Array,
  followerCounts: Uint32Array,
  clusterSizes: Uint32Array,
  rootShareIds?: Uint16Array,
  rootShares?: Float32Array
): void {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  layoutScale = Math.max(1, Math.pow(N / 450, 0.36));

  nodeDegree = new Uint32Array(N);
  const edgeCount = edges.length >>> 1;
  for (let e = 0; e < edgeCount; e++) {
    nodeDegree[edges[e * 2]]++;
    nodeDegree[edges[e * 2 + 1]]++;
  }

  const { slotOrder } = buildClusterSlots(clusterSizes, rootShareIds, rootShares);
  const sectorCount = Math.max(1, slotOrder.length);
  const { sectorX, sectorY, sectorZ } = solveOrganicClusterLayout(slotOrder, clusterSizes);

  // Measure natural organic bounding radius for any rare untracked tail clusters (>256 or size<5)
  let maxOrganicR = 180 * layoutScale;
  for (let s = 0; s < sectorCount; s++) {
    const r = Math.hypot(sectorX[s], sectorY[s], is3D ? sectorZ[s] : 0) + slotRadius[s];
    if (r > maxOrganicR) maxOrganicR = r;
  }

  // Compute one shared organic satellite anchor per untracked tail cluster (>256 or size<5)
  // using all cross-cluster edges of that cluster, so a tail cluster's bridge hub and followers
  // NEVER split onto opposite sides of the graph into long radial beams.
  const cCount = Math.max(1, clusterCount);
  const tailBridgeX = new Float64Array(cCount);
  const tailBridgeY = new Float64Array(cCount);
  const tailBridgeZ = new Float64Array(cCount);
  const tailBridgeW = new Float64Array(cCount);
  const slotLen = clusterToSlot.length;
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u >= N || v >= N || u === rootIdx || v === rootIdx) continue;
    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu === cv || cu >= cCount || cv >= cCount) continue;
    const su = cu < slotLen ? clusterToSlot[cu] : -1;
    const sv = cv < slotLen ? clusterToSlot[cv] : -1;
    const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
    if (su < 0 && sv >= 0 && sv < sectorCount) {
      tailBridgeX[cu] += sectorX[sv] * w;
      tailBridgeY[cu] += sectorY[sv] * w;
      tailBridgeZ[cu] += sectorZ[sv] * w;
      tailBridgeW[cu] += w;
    } else if (sv < 0 && su >= 0 && su < sectorCount) {
      tailBridgeX[cv] += sectorX[su] * w;
      tailBridgeY[cv] += sectorY[su] * w;
      tailBridgeZ[cv] += sectorZ[su] * w;
      tailBridgeW[cv] += w;
    }
  }

  const tailAnchorX = new Float32Array(cCount);
  const tailAnchorY = new Float32Array(cCount);
  const tailAnchorZ = new Float32Array(cCount);
  const outerBaseR = maxOrganicR * 1.04;
  for (let c = 0; c < cCount; c++) {
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    if (slot >= 0 && slot < sectorCount) continue;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const tailSpread = Math.min(20 + Math.sqrt(cSize) * 3.0, 56);
    const ang = goldenAngle * (c + 1);
    if (tailBridgeW[c] > 0) {
      const invW = 1 / tailBridgeW[c];
      const cx = tailBridgeX[c] * invW;
      const cy = tailBridgeY[c] * invW;
      const cz = is3D ? tailBridgeZ[c] * invW : 0;
      const offsetDist = tailSpread * 1.6 + 42;
      const zOff = is3D ? (hashUnit(c * 131 + 17) * 2 - 1) * offsetDist * 0.7 : 0;
      const xyR = is3D ? Math.sqrt(Math.max(0, offsetDist * offsetDist - zOff * zOff)) : offsetDist;
      tailAnchorX[c] = cx + Math.cos(ang) * xyR;
      tailAnchorY[c] = cy + Math.sin(ang) * xyR;
      tailAnchorZ[c] = cz + zOff;
    } else {
      tailAnchorX[c] = Math.cos(ang) * outerBaseR;
      tailAnchorY[c] = Math.sin(ang) * outerBaseR;
      tailAnchorZ[c] = is3D ? Math.sin((c + 1) * 1.13) * outerBaseR * 0.55 : 0;
    }
  }

  const seenInCluster = new Uint32Array(cCount);

  for (let i = 0; i < N; i++) {
    const d = Math.min(distances[i], 15);
    const followers = followerCounts[i];
    nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(followers + 1) * 0.58;

    if (i === rootIdx || d === 0) {
      posX[i] = sectorX[0] ?? 0;
      posY[i] = sectorY[0] ?? 0;
      posZ[i] = is3D ? (sectorZ[0] ?? 0) : 0;
      continue;
    }

    const c = clusterIds[i];
    const localIdx = seenInCluster[c]++;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const slot = c < slotLen ? clusterToSlot[c] : -1;

    let baseX: number;
    let baseY: number;
    let baseZ: number;
    let clusterSpread: number;
    if (slot >= 0 && slot < sectorCount) {
      baseX = sectorX[slot];
      baseY = sectorY[slot];
      baseZ = sectorZ[slot];
      clusterSpread = slotRadius[slot];
    } else {
      baseX = tailAnchorX[c];
      baseY = tailAnchorY[c];
      baseZ = tailAnchorZ[c];
      clusterSpread = Math.min(20 + Math.sqrt(cSize) * 3.0, 56);
    }

    let ox: number;
    let oy: number;
    let oz: number;
    if (is3D) {
      let h = Math.imul((localIdx + 1) ^ Math.imul(c + 1, 0x9e3779b1), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      const u = (((h ^ (h >>> 16)) >>> 0) + 0.5) / 4294967296;
      const y = 1 - u * 2;
      const radAtY = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = goldenAngle * localIdx + c * 1.7;
      const spreadR = clusterSpread * Math.cbrt((localIdx + 0.5) / cSize);
      ox = Math.cos(theta) * radAtY * spreadR;
      oy = y * spreadR;
      oz = Math.sin(theta) * radAtY * spreadR;
    } else {
      const spreadR = clusterSpread * Math.sqrt((localIdx + 0.5) / cSize);
      const theta = goldenAngle * localIdx + c * 1.7;
      ox = Math.cos(theta) * spreadR;
      oy = Math.sin(theta) * spreadR;
      oz = 0;
    }

    // Keep nodes seeded organically inside their own cluster without pulling hubs off-center
    posX[i] = baseX + ox;
    posY[i] = baseY + oy;
    posZ[i] = is3D ? baseZ + oz : 0;
  }

  velX.fill(0);
  velY.fill(0);
  velZ.fill(0);
}

function computeGridRepulsion(repulsionStrength: number): void {
  if (N <= 1) return;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < N; i++) {
    const x = posX[i], y = posY[i], z = is3D ? posZ[i] : 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const dim = is3D ? 12 : 32;
  const totalCells = is3D ? dim * dim * dim : dim * dim;
  const spanX = Math.max(maxX - minX, 20);
  const spanY = Math.max(maxY - minY, 20);
  const spanZ = is3D ? Math.max(maxZ - minZ, 20) : 1;
  const invSpanX = (dim - 0.001) / spanX;
  const invSpanY = (dim - 0.001) / spanY;
  const invSpanZ = is3D ? (dim - 0.001) / spanZ : 0;

  if (nodeCell.length < N) {
    nodeCell = new Uint16Array(N);
  }
  for (let c = 0; c < totalCells; c++) {
    gMass[c] = 0;
    gSumX[c] = 0;
    gSumY[c] = 0;
    gSumZ[c] = 0;
    gFx[c] = 0;
    gFy[c] = 0;
    gFz[c] = 0;
  }

  const dimSq = dim * dim;
  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      repX[i] = 0;
      repY[i] = 0;
      repZ[i] = 0;
      continue;
    }
    const bx = posX[i];
    const by = posY[i];
    const bz = is3D ? posZ[i] : 0;
    const bw = nodeWeight[i];
    let gx = ((bx - minX) * invSpanX) | 0;
    let gy = ((by - minY) * invSpanY) | 0;
    if (gx < 0) gx = 0;
    else if (gx >= dim) gx = dim - 1;
    if (gy < 0) gy = 0;
    else if (gy >= dim) gy = dim - 1;
    let cell = gy * dim + gx;
    if (is3D) {
      let gz = ((bz - minZ) * invSpanZ) | 0;
      if (gz < 0) gz = 0;
      else if (gz >= dim) gz = dim - 1;
      cell += gz * dimSq;
    }
    nodeCell[i] = cell;
    gMass[cell] += bw;
    gSumX[cell] += bx * bw;
    gSumY[cell] += by * bw;
    if (is3D) gSumZ[cell] += bz * bw;
  }

  let activeCount = 0;
  for (let c = 0; c < totalCells; c++) {
    const m = gMass[c];
    if (m > 0) {
      const invM = 1 / m;
      gComX[c] = gSumX[c] * invM;
      gComY[c] = gSumY[c] * invM;
      gComZ[c] = is3D ? gSumZ[c] * invM : 0;
      gActive[activeCount++] = c;
    }
  }

  // Pairwise cell-to-cell far-field repulsion (~0.5ms for ~250 active cells)
  const cellSize = Math.max(spanX, spanY, is3D ? spanZ : 0) / dim;
  const farSoftening = Math.max(24.0, cellSize * cellSize * 0.25);
  for (let ai = 0; ai < activeCount; ai++) {
    const a = gActive[ai];
    const ax = gComX[a];
    const ay = gComY[a];
    const az = gComZ[a];
    const ma = gMass[a];
    let afx = gFx[a];
    let afy = gFy[a];
    let afz = gFz[a];
    for (let bi = ai + 1; bi < activeCount; bi++) {
      const b = gActive[bi];
      const dx = ax - gComX[b];
      const dy = ay - gComY[b];
      const dz = is3D ? az - gComZ[b] : 0;
      const distSq = dx * dx + dy * dy + dz * dz + farSoftening;
      const invDist = 1 / Math.sqrt(distSq);
      const factor = (repulsionStrength * invDist) / distSq;
      const fa = factor * gMass[b];
      const fb = factor * ma;
      afx += dx * fa;
      afy += dy * fa;
      if (is3D) afz += dz * fa;
      gFx[b] -= dx * fb;
      gFy[b] -= dy * fb;
      if (is3D) gFz[b] -= dz * fb;
    }
    gFx[a] = afx;
    gFy[a] = afy;
    if (is3D) gFz[a] = afz;
  }

  // Per-node force = cell far-field + smooth intra-cell radial expansion
  const localSoftening = Math.max(18.0, cellSize * cellSize * 0.35);
  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      repX[i] = 0;
      repY[i] = 0;
      repZ[i] = 0;
      continue;
    }
    const c = nodeCell[i];
    let fx = gFx[c];
    let fy = gFy[c];
    let fz = is3D ? gFz[c] : 0;
    const localMass = gMass[c] - nodeWeight[i];
    if (localMass > 0.01) {
      const dx = posX[i] - gComX[c];
      const dy = posY[i] - gComY[c];
      const dz = is3D ? posZ[i] - gComZ[c] : 0;
      const distSq = dx * dx + dy * dy + dz * dz + localSoftening;
      const invDist = 1 / Math.sqrt(distSq);
      const f = (repulsionStrength * 0.62 * localMass * invDist) / distSq;
      fx += dx * f;
      fy += dy * f;
      if (is3D) fz += dz * f;
    }
    repX[i] = fx;
    repY[i] = fy;
    repZ[i] = is3D ? fz : 0;
  }
}

function stepPhysics(): void {
  if (N <= 1) return;

  // Use O(N) Particle-Mesh grid repulsion for large graphs (N > 8,000) and exact Barnes-Hut below
  const repulsion = N > 40_000 ? 160 : N > 15_000 ? 185 : N > 5_000 ? 210 : N > 1_500 ? 270 : 340;
  if (N > 8_000) {
    const repStride = N > 150_000 ? 4 : N > 40_000 ? 2 : 1;
    if (tickCount % repStride === 0) {
      computeGridRepulsion(repulsion);
    }
  } else {
    const theta = N > 5_000 ? 1.38 : N > 1_500 ? 1.05 : 0.8;
    computeBarnesHutRepulsion(theta * theta, repulsion);
  }
  tickCount++;

  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) continue;
    velX[i] += repX[i] * alpha;
    velY[i] += repY[i] * alpha;
    if (is3D) velZ[i] += repZ[i] * alpha;
  }

  // Cluster-aware, degree-normalized spring attraction:
  // - Intra-cluster edges pull tightly so communities form crisp constellations
  // - Inter-cluster bridge edges stretch gently so communities stay clearly separated
  // - Root star edges stay light so root doesn't collapse distinct clusters into one ball
  const edgeCount = edges.length >>> 1;
  const baseRestLen = N > 3000 ? 48 : 60;
  const springK = (N > 3000 ? 0.085 : 0.115) * alpha;

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const uPinned = pinnedMask !== null && pinnedMask[u] === 1;
    const vPinned = pinnedMask !== null && pinnedMask[v] === 1;
    if (uPinned && vPinned) continue;
    const dx = posX[v] - posX[u];
    const dy = posY[v] - posY[u];
    const dz = is3D ? posZ[v] - posZ[u] : 0;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz + 1.0);
    const isMutual = (edgeFlags[e] & 1) !== 0;
    const isRootEdge = u === rootIdx || v === rootIdx;
    const sameCluster = clusterIds[u] === clusterIds[v];

    let rest = baseRestLen;
    let mult = 1.0;
    if (isRootEdge) {
      if (sameCluster) {
        // Keep root woven tightly into its own organic community
        rest = isMutual ? baseRestLen * 0.65 : baseRestLen * 0.85;
        mult = isMutual ? 0.95 : 0.60;
      } else {
        rest = baseRestLen * 1.75;
        mult = isMutual ? 0.22 : 0.14;
      }
    } else if (sameCluster) {
      rest = isMutual ? baseRestLen * 0.56 : baseRestLen * 0.72;
      mult = isMutual ? 2.05 : 1.45;
    } else {
      rest = baseRestLen * 2.15;
      mult = isMutual ? 0.14 : 0.08;
    }

    const degNorm = 1 / Math.sqrt(Math.max(nodeDegree[u], nodeDegree[v], 1));
    const k = springK * mult * degNorm;
    const f = ((dist - rest) / dist) * k;
    const fx = dx * f;
    const fy = dy * f;
    const fz = dz * f;

    if (!uPinned) {
      velX[u] += fx;
      velY[u] += fy;
      if (is3D) velZ[u] += fz;
    }
    if (!vPinned) {
      velX[v] -= fx;
      velY[v] -= fy;
      if (is3D) velZ[v] -= fz;
    }
  }

  // Compute live centroids of tracked clusters (slot 0 = root's community) and gentle inter-cluster separation
  const M = majorClusterCount;
  if (M > 1) {
    for (let s = 0; s < M; s++) {
      cSumX[s] = 0;
      cSumY[s] = 0;
      cSumZ[s] = 0;
      cCnt[s] = 0;
      cPushX[s] = 0;
      cPushY[s] = 0;
      cPushZ[s] = 0;
    }
    const slotLen = clusterToSlot.length;
    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const c = clusterIds[i];
      if (c < slotLen) {
        const s = clusterToSlot[c];
        if (s >= 0 && s < M) {
          cSumX[s] += posX[i];
          cSumY[s] += posY[i];
          if (is3D) cSumZ[s] += posZ[i];
          cCnt[s]++;
        }
      }
    }
    for (let s = 0; s < M; s++) {
      if (cCnt[s] > 0) {
        cSumX[s] /= cCnt[s];
        cSumY[s] /= cCnt[s];
        if (is3D) cSumZ[s] /= cCnt[s];
      }
    }

    // Soft non-overlap ONLY between cluster centroids: lets organically adjacent communities
    // stay nestled side-by-side in real continents/chains without blasting into an artificial sphere.
    const sepK = 0.042 * alpha;
    for (let a = 0; a < M; a++) {
      if (cCnt[a] === 0) continue;
      const ra = slotRadius[a];
      for (let b = a + 1; b < M; b++) {
        if (cCnt[b] === 0) continue;
        const dx = cSumX[a] - cSumX[b];
        const dy = cSumY[a] - cSumY[b];
        const dz = is3D ? cSumZ[a] - cSumZ[b] : 0;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const pairMinSep = (ra + slotRadius[b]) * 1.04;
        if (dist < pairMinSep) {
          const push = ((pairMinSep - dist) / dist) * sepK;
          cPushX[a] += dx * push;
          cPushY[a] += dy * push;
          cPushZ[a] += dz * push;
          cPushX[b] -= dx * push;
          cPushY[b] -= dy * push;
          cPushZ[b] -= dz * push;
        }
      }
    }
  }

  // Ultra-light global centering (preserves asymmetric organic silhouette) + cluster cohesion
  const centerK = 0.0024 * alpha;
  const cohesionK = 0.032 * alpha;
  const damping = 0.76;
  const maxSpeed = 30;
  const slotLen = clusterToSlot.length;

  for (let i = 0; i < N; i++) {
    // During incremental patches, keep already-settled existing stars (including root) strictly
    // anchored at their exact coordinates so live updates never jolt or shift the visible graph.
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      velX[i] = 0;
      velY[i] = 0;
      velZ[i] = 0;
      continue;
    }

    if (i === rootIdx) {
      // Let root ride organically inside its own community (slot 0) rather than forcing (0, 0, 0)
      if (M > 0 && cCnt[0] > 0) {
        const pull = 0.14;
        posX[i] += (cSumX[0] - posX[i]) * pull;
        posY[i] += (cSumY[0] - posY[i]) * pull;
        posZ[i] = is3D ? posZ[i] + (cSumZ[0] - posZ[i]) * pull : 0;
      }
      velX[i] = 0;
      velY[i] = 0;
      velZ[i] = 0;
      continue;
    }

    const x = posX[i];
    const y = posY[i];
    const z = is3D ? posZ[i] : 0;

    let ax = -x * centerK;
    let ay = -y * centerK;
    let az = is3D ? -z * centerK : 0;

    const c = clusterIds[i];
    const s = c < slotLen ? clusterToSlot[c] : -1;
    if (M > 1 && s >= 0 && s < M && cCnt[s] > 0) {
      ax += (cSumX[s] - x) * cohesionK + cPushX[s];
      ay += (cSumY[s] - y) * cohesionK + cPushY[s];
      if (is3D) az += (cSumZ[s] - z) * cohesionK + cPushZ[s];
    }

    let vx = (velX[i] + ax) * damping;
    let vy = (velY[i] + ay) * damping;
    let vz = is3D ? (velZ[i] + az) * damping : 0;

    const speedSq = vx * vx + vy * vy + vz * vz;
    if (speedSq > maxSpeed * maxSpeed) {
      const s = maxSpeed / Math.sqrt(speedSq);
      vx *= s;
      vy *= s;
      vz *= s;
    }

    velX[i] = vx;
    velY[i] = vy;
    velZ[i] = vz;
    posX[i] = x + vx;
    posY[i] = y + vy;
    posZ[i] = is3D ? z + vz : posZ[i] * 0.82;
  }

  const decay =
    pinnedMask !== null
      ? 0.915
      : N > 150_000
        ? 0.895
        : N > 40_000
          ? 0.922
          : N > 15_000
            ? 0.948
            : N > 5_000
              ? 0.964
              : N > 1_500
                ? 0.974
                : 0.980;
  alpha *= decay;
}

function emitPositions(settled: boolean): void {
  const out = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    out[i * 3] = posX[i];
    out[i * 3 + 1] = posY[i];
    out[i * 3 + 2] = is3D ? posZ[i] : 0;
  }
  const msg: LayoutWorkerOut = { type: "positions", runId, positions: out, alpha, settled };
  self.postMessage(msg, [out.buffer]);
}

function clearLoop(): void {
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
}

let lastProgressMs = 0;

function emitLayoutProgress(stage: string, progress: number, force = false): void {
  const now = performance.now();
  if (!force && now - lastProgressMs < 32) return;
  lastProgressMs = now;
  const msg: LayoutWorkerOut = {
    type: "progress",
    runId,
    stage,
    progress: Math.max(0, Math.min(1, progress)),
  };
  self.postMessage(msg);
}

const PRESETTLE_NODE_THRESHOLD = 5_000;

function preSettleTicks(
  maxTicks: number,
  minAlpha = 0.008,
  onTick?: (completed: number, total: number) => void
): void {
  for (let t = 0; t < maxTicks && alpha > minAlpha; t++) {
    stepPhysics();
    onTick?.(t + 1, maxTicks);
  }
}

function loop(): void {
  clearLoop();
  if (paused || N === 0) return;

  const t0 = performance.now();
  const ticks = N <= 800 ? 2 : 1;
  for (let t = 0; t < ticks && alpha > 0.006; t++) {
    stepPhysics();
  }

  const settled = alpha <= 0.006;
  const now = performance.now();
  const emitInterval = N > 12_000 ? 24 : 16;
  if (settled || now - lastEmitMs >= emitInterval) {
    lastEmitMs = now;
    emitPositions(settled);
  }

  if (!settled) {
    const elapsed = now - t0;
    timerId = setTimeout(loop, Math.max(4, 16 - elapsed));
  }
}

function hasValidSeedPositions(
  seedPositions: Float32Array,
  nodeCount: number,
  rootIndex: number,
  mode3D: boolean
): boolean {
  if (nodeCount <= 0 || seedPositions.length < nodeCount * 3) return false;
  if (nodeCount === 1) {
    return (
      Number.isFinite(seedPositions[0]) &&
      Number.isFinite(seedPositions[1]) &&
      Number.isFinite(seedPositions[2])
    );
  }
  let nonZeroNonRoot = 0;
  let maxR2 = 0;
  for (let i = 0; i < nodeCount; i++) {
    const o = i * 3;
    const x = seedPositions[o];
    const y = seedPositions[o + 1];
    const z = seedPositions[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    if (i === rootIndex) continue;
    const r2 = x * x + y * y + (mode3D ? z * z : 0);
    if (r2 > 1e-4) nonZeroNonRoot++;
    if (r2 > maxR2) maxR2 = r2;
  }
  const nonRootCount = rootIndex >= 0 && rootIndex < nodeCount ? nodeCount - 1 : nodeCount;
  return nonZeroNonRoot >= Math.max(1, Math.ceil(nonRootCount * 0.5)) && maxR2 >= 1;
}

function runFreshLayout(msg: {
  runId: number;
  nodeCount: number;
  rootIndex: number;
  is3D: boolean;
  maxClusters?: number;
  distances: Uint8Array;
  followerCounts: Uint32Array;
  edges: Uint32Array;
  edgeFlags: Uint8Array;
}): void {
  clearLoop();
  pinnedMask = null;
  runId = msg.runId;
  N = msg.nodeCount;
  rootIdx = msg.rootIndex;
  is3D = msg.is3D;
  if (typeof msg.maxClusters === "number") {
    maxClustersLimit = msg.maxClusters;
  }
  edges = msg.edges;
  edgeFlags = msg.edgeFlags;

  posX = new Float32Array(N);
  posY = new Float32Array(N);
  posZ = new Float32Array(N);
  velX = new Float32Array(N);
  velY = new Float32Array(N);
  velZ = new Float32Array(N);
  repX = new Float32Array(N);
  repY = new Float32Array(N);
  repZ = new Float32Array(N);
  tickCount = 0;
  nodeWeight = new Float32Array(N);

  // Run Louvain community detection before seeding organic layout positions
  emitLayoutProgress("Finding communities", 0.02, true);
  const comm = detectCommunities(N, edges, edgeFlags, rootIdx, 1.12, maxClustersLimit, (p) => {
    emitLayoutProgress("Finding communities", 0.02 + p * 0.4);
  });
  clusterIds = comm.clusterIds;
  clusterCount = comm.clusterCount;

  const clusterIdsOut = clusterIds.slice();
  const clusterSizesOut = comm.clusterSizes.slice();
  const rootClusterIdsOut = comm.rootClusterIds.slice();
  const rootClusterSharesOut = comm.rootClusterShares.slice();
  const clusterMsg: LayoutWorkerOut = {
    type: "clusters",
    runId,
    clusterIds: clusterIdsOut,
    clusterCount,
    clusterSizes: clusterSizesOut,
    rootClusterIds: rootClusterIdsOut,
    rootClusterShares: rootClusterSharesOut,
  };
  self.postMessage(clusterMsg, [
    clusterIdsOut.buffer,
    clusterSizesOut.buffer,
    rootClusterIdsOut.buffer,
    rootClusterSharesOut.buffer,
  ]);

  lastDistances = msg.distances;
  lastFollowerCounts = msg.followerCounts;
  lastClusterSizes = comm.clusterSizes;
  lastRootShareIds = comm.rootClusterIds;
  lastRootShares = comm.rootClusterShares;

  emitLayoutProgress("Arranging clusters", 0.45, true);
  initializeClusterPositions(
    msg.distances,
    msg.followerCounts,
    comm.clusterSizes,
    comm.rootClusterIds,
    comm.rootClusterShares
  );
  emitLayoutProgress("Settling layout", 0.56, true);
  alpha = 1.0;
  lastEmitMs = 0;
  if (N > PRESETTLE_NODE_THRESHOLD) {
    // Large graphs: pre-settle offscreen inside the worker using O(N) grid repulsion
    // (~60ms at 25k, ~220ms at 100k, ~500ms at 370k) and deliver one clean settled frame with zero choppy stepping.
    preSettleTicks(N > 150_000 ? 32 : N > 40_000 ? 55 : 65, 0.01, (done, total) => {
      emitLayoutProgress("Settling layout", 0.56 + 0.43 * (done / total));
    });
    alpha = 0;
    emitLayoutProgress("Settling layout", 1, true);
    emitPositions(true);
  } else {
    // Small/medium graphs: warm up 10 ticks so it starts organic, then settle at silky 60fps.
    if (N > 1) {
      preSettleTicks(10, 0.02, (done, total) => {
        emitLayoutProgress("Settling layout", 0.56 + 0.43 * (done / total));
      });
    }
    emitLayoutProgress("Settling layout", 1, true);
    emitPositions(N <= 1 || alpha <= 0.006);
    if (!paused && N > 1 && alpha > 0.006) {
      timerId = setTimeout(loop, 8);
    }
  }
}

self.onmessage = (event: MessageEvent<LayoutWorkerIn>) => {
  const msg = event.data;
  switch (msg.type) {
    case "start": {
      runFreshLayout(msg);
      break;
    }
    case "patch": {
      if (
        msg.nodeCount > 1 &&
        (msg.clusterCount <= 0 ||
          !hasValidSeedPositions(msg.seedPositions, msg.nodeCount, msg.rootIndex, msg.is3D))
      ) {
        runFreshLayout(msg);
        break;
      }
      clearLoop();
      runId = msg.runId;
      N = msg.nodeCount;
      rootIdx = msg.rootIndex;
      is3D = msg.is3D;
      edges = msg.edges;
      edgeFlags = msg.edgeFlags;
      clusterIds = msg.clusterIds;
      clusterCount = msg.clusterCount;
      pinnedMask = msg.pinnedMask;

      layoutScale = Math.max(1, Math.pow(N / 450, 0.36));
      posX = new Float32Array(N);
      posY = new Float32Array(N);
      posZ = new Float32Array(N);
      velX = new Float32Array(N);
      velY = new Float32Array(N);
      velZ = new Float32Array(N);
      repX = new Float32Array(N);
      repY = new Float32Array(N);
      repZ = new Float32Array(N);
      nodeWeight = new Float32Array(N);
      nodeDegree = new Uint32Array(N);
      tickCount = 0;

      for (let i = 0; i < N; i++) {
        posX[i] = msg.seedPositions[i * 3];
        posY[i] = msg.seedPositions[i * 3 + 1];
        posZ[i] = msg.seedPositions[i * 3 + 2];
        const d = Math.min(msg.distances[i], 15);
        nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(msg.followerCounts[i] + 1) * 0.58;
      }

      const edgeCount = edges.length >>> 1;
      for (let e = 0; e < edgeCount; e++) {
        nodeDegree[edges[e * 2]]++;
        nodeDegree[edges[e * 2 + 1]]++;
      }

      lastDistances = msg.distances;
      lastFollowerCounts = msg.followerCounts;
      lastClusterSizes = msg.clusterSizes;
      buildClusterSlots(msg.clusterSizes);

      let hasUnpinned = false;
      for (let i = 0; i < N; i++) {
        if (pinnedMask[i] === 0) {
          hasUnpinned = true;
          break;
        }
      }

      if (!hasUnpinned || !msg.hasChanges || N <= 1) {
        alpha = 0;
        emitPositions(true);
      } else if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 0.28;
        preSettleTicks(20, 0.015);
        alpha = 0;
        emitPositions(true);
      } else {
        alpha = 0.28;
        lastEmitMs = 0;
        emitPositions(false);
        if (!paused) {
          timerId = setTimeout(loop, 8);
        }
      }
      break;
    }
    case "setMaxClusters": {
      const nextCap = Math.max(0, Math.floor(msg.maxClusters || 0));
      if (nextCap === maxClustersLimit) break;
      maxClustersLimit = nextCap;
      if (N <= 1 || lastDistances.length !== N || lastFollowerCounts.length !== N) break;
      runFreshLayout({
        runId,
        nodeCount: N,
        rootIndex: rootIdx,
        is3D,
        maxClusters: maxClustersLimit,
        distances: lastDistances,
        followerCounts: lastFollowerCounts,
        edges,
        edgeFlags,
      });
      break;
    }
    case "setMode": {
      if (is3D === msg.is3D) break;
      pinnedMask = null;
      is3D = msg.is3D;
      if (N === 0) break;
      if (N > 1 && lastClusterSizes.length > 0 && lastDistances.length === N && lastFollowerCounts.length === N) {
        // Re-solve organic cluster positions natively in 3D or 2D so toggling dimensions produces
        // a true organic 3D/2D network rather than artificial Z bands.
        initializeClusterPositions(
          lastDistances,
          lastFollowerCounts,
          lastClusterSizes,
          lastRootShareIds,
          lastRootShares
        );
      }
      if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 0.75;
        preSettleTicks(N > 150_000 ? 28 : 42, 0.012);
        alpha = 0;
        emitPositions(true);
      } else {
        alpha = Math.max(alpha, 0.75);
        if (!paused && N > 1) loop();
        else emitPositions(true);
      }
      break;
    }
    case "setPaused": {
      paused = msg.paused;
      if (paused) clearLoop();
      else if (alpha > 0.006 && N > 1) loop();
      break;
    }
    case "reheat": {
      pinnedMask = null;
      alpha = 0.85;
      if (!paused && N > 1) loop();
      break;
    }
    case "stop": {
      clearLoop();
      N = 0;
      break;
    }
  }
};
