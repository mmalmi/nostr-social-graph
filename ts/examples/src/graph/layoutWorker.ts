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
  | { type: "setPaused"; paused: boolean }
  | { type: "reheat" }
  | { type: "stop" };

export type LayoutWorkerOut =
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
let majorClusterCount = 0;
let clusterAvgSpacing = 220;
let rootClusterId = 0;
let clusterToSlot = new Int32Array(0);
let edges: Uint32Array = new Uint32Array(0);
let edgeFlags: Uint8Array = new Uint8Array(0);
let pinnedMask: Uint8Array | null = null;

// Dynamic per-tick cluster centroid buffers (slot 0 is always root's primary community)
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

function buildClusterSlots(
  sizes: Uint32Array,
  rootShareIds?: Uint16Array,
  rootShares?: Float32Array
): { slotOrder: number[]; fieldRadius: number } {
  rootClusterId = rootIdx >= 0 && rootIdx < clusterIds.length ? clusterIds[rootIdx] : 0;
  const totalSlots = Math.max(clusterCount, rootClusterId + 1);
  clusterToSlot = new Int32Array(totalSlots).fill(-1);

  const rootShareMap = new Map<number, number>();
  if (rootShareIds && rootShares) {
    for (let i = 0; i < rootShareIds.length; i++) {
      rootShareMap.set(rootShareIds[i], rootShares[i]);
    }
  }

  // Slot 0 is always root's primary community so root sits inside its own community at the center.
  const otherCandidates: number[] = [];
  for (let c = 0; c < clusterCount; c++) {
    if (c === rootClusterId) continue;
    if ((sizes[c] ?? 0) >= 5) otherCandidates.push(c);
  }
  // Place communities root connects to most strongly in the inner shells right around root's community.
  otherCandidates.sort((a, b) => {
    const sa = rootShareMap.get(a) ?? 0;
    const sb = rootShareMap.get(b) ?? 0;
    if (sb !== sa) return sb - sa;
    return (sizes[b] ?? 0) - (sizes[a] ?? 0) || a - b;
  });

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

  const sectorCount = Math.max(1, majorClusterCount);
  const fieldRadius =
    sectorCount <= 1
      ? 0
      : 170 * layoutScale * Math.pow(Math.max(1, sectorCount / 10), is3D ? 0.22 : 0.30);
  clusterAvgSpacing =
    sectorCount <= 1
      ? 140 * layoutScale
      : is3D
        ? (1.55 * fieldRadius) / Math.cbrt(sectorCount)
        : (1.70 * fieldRadius) / Math.sqrt(sectorCount);
  const maxClusterSpread = Math.max(24, clusterAvgSpacing * 0.44);
  for (let s = 0; s < majorClusterCount; s++) {
    const cSize = Math.max(1, sizes[slotOrder[s]] ?? 1);
    slotRadius[s] = Math.min(18 + Math.sqrt(cSize) * 3.4, maxClusterSpread);
  }

  return { slotOrder, fieldRadius };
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

  const { slotOrder, fieldRadius } = buildClusterSlots(clusterSizes, rootShareIds, rootShares);
  const sectorCount = Math.max(1, slotOrder.length);

  // Slot 0 (root's primary community) sits at the center (0, 0, 0) wrapping around root.
  // Remaining communities radiate outward: single shell for small counts, volumetric Fibonacci
  // ball (3D) or Phyllotaxis Vogel disk (2D) for larger cluster counts.
  const sectorX = new Float32Array(sectorCount);
  const sectorY = new Float32Array(sectorCount);
  const sectorZ = new Float32Array(sectorCount);
  const otherCount = Math.max(0, sectorCount - 1);
  const minShellR = Math.max(slotRadius[0] * 1.9, clusterAvgSpacing * 1.15);

  for (let s = 1; s < sectorCount; s++) {
    const rank = s - 1;
    if (otherCount <= 14) {
      const shellR = Math.max(minShellR, fieldRadius);
      if (is3D) {
        const y = 1 - ((rank + 0.5) / otherCount) * 2;
        const radAtY = Math.sqrt(Math.max(0, 1 - y * y));
        const theta = goldenAngle * rank + 0.4;
        sectorX[s] = Math.cos(theta) * radAtY * shellR;
        sectorY[s] = y * shellR;
        sectorZ[s] = Math.sin(theta) * radAtY * shellR;
      } else {
        const theta = (rank / otherCount) * Math.PI * 2 - Math.PI * 0.5;
        sectorX[s] = Math.cos(theta) * shellR;
        sectorY[s] = Math.sin(theta) * shellR;
        sectorZ[s] = 0;
      }
    } else {
      const frac = (rank + 0.5) / otherCount;
      const maxR = Math.max(minShellR + 40, fieldRadius);
      if (is3D) {
        const r = minShellR + (maxR - minShellR) * Math.cbrt(frac);
        const y = 1 - frac * 2;
        const radAtY = Math.sqrt(Math.max(0, 1 - y * y));
        const theta = goldenAngle * (rank + 1) + 0.4;
        sectorX[s] = Math.cos(theta) * radAtY * r;
        sectorY[s] = y * r;
        sectorZ[s] = Math.sin(theta) * radAtY * r;
      } else {
        const r = minShellR + (maxR - minShellR) * Math.sqrt(frac);
        const theta = goldenAngle * (rank + 1);
        sectorX[s] = Math.cos(theta) * r;
        sectorY[s] = Math.sin(theta) * r;
        sectorZ[s] = 0;
      }
    }
  }

  const seenInCluster = new Uint32Array(Math.max(1, clusterCount));
  const outerBaseR = Math.max(220 * layoutScale, fieldRadius * 1.04);

  for (let i = 0; i < N; i++) {
    const d = Math.min(distances[i], 15);
    const followers = followerCounts[i];
    nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(followers + 1) * 0.58;

    if (i === rootIdx || d === 0) {
      posX[i] = 0;
      posY[i] = 0;
      posZ[i] = 0;
      continue;
    }

    const c = clusterIds[i];
    const localIdx = seenInCluster[c]++;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const slot = c < clusterToSlot.length ? clusterToSlot[c] : -1;

    // Scatter nodes in a compact organic cloud around their cluster's sector center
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
      const ang = goldenAngle * (c + 1);
      baseX = Math.cos(ang) * outerBaseR;
      baseY = Math.sin(ang) * outerBaseR;
      baseZ = is3D ? Math.sin((c + 1) * 1.13) * outerBaseR * 0.6 : 0;
      clusterSpread = Math.min(20 + Math.sqrt(cSize) * 3.0, Math.max(24, clusterAvgSpacing * 0.35));
    }

    if (is3D) {
      // Murmur3-mixed latitude independent of goldenAngle so 3D clusters form isotropic spherical clouds
      let h = Math.imul((localIdx + 1) ^ Math.imul(c + 1, 0x9e3779b1), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      const u = (((h ^ (h >>> 16)) >>> 0) + 0.5) / 4294967296;
      const y = 1 - u * 2;
      const radAtY = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = goldenAngle * localIdx + c * 1.7;
      const spreadR = clusterSpread * Math.cbrt((localIdx + 0.5) / cSize);
      posX[i] = baseX + Math.cos(theta) * radAtY * spreadR;
      posY[i] = baseY + y * spreadR;
      posZ[i] = baseZ + Math.sin(theta) * radAtY * spreadR;
    } else {
      const spreadR = clusterSpread * Math.sqrt((localIdx + 0.5) / cSize);
      const theta = goldenAngle * localIdx + c * 1.7;
      posX[i] = baseX + Math.cos(theta) * spreadR;
      posY[i] = baseY + Math.sin(theta) * spreadR;
      posZ[i] = 0;
    }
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
        // Keep root's own community anchored smoothly around root at the center
        rest = isMutual ? baseRestLen * 0.72 : baseRestLen * 0.92;
        mult = isMutual ? 0.75 : 0.48;
      } else {
        rest = baseRestLen * 1.6;
        mult = isMutual ? 0.24 : 0.16;
      }
    } else if (sameCluster) {
      rest = isMutual ? baseRestLen * 0.56 : baseRestLen * 0.72;
      mult = isMutual ? 2.05 : 1.45;
    } else {
      rest = baseRestLen * 1.85;
      mult = isMutual ? 0.34 : 0.20;
    }

    const degNorm = 1 / Math.sqrt(Math.max(nodeDegree[u], nodeDegree[v], 1));
    const k = springK * mult * degNorm;
    const f = ((dist - rest) / dist) * k;
    const fx = dx * f;
    const fy = dy * f;
    const fz = dz * f;

    velX[u] += fx;
    velY[u] += fy;
    velX[v] -= fx;
    velY[v] -= fy;
    if (is3D) {
      velZ[u] += fz;
      velZ[v] -= fz;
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

    // Keep root's community (slot 0) centered smoothly around root at (0, 0, 0)
    if (cCnt[0] > 0) {
      const rootAnchorK = 0.045 * alpha;
      cPushX[0] -= cSumX[0] * rootAnchorK;
      cPushY[0] -= cSumY[0] * rootAnchorK;
      if (is3D) cPushZ[0] -= cSumZ[0] * rootAnchorK;
    }

    // O(M^2) size-aware centroid separation keeps all distinct communities cleanly spaced apart
    const sepFloor = clusterAvgSpacing * 0.75;
    const sepK = 0.052 * alpha;
    for (let a = 0; a < M; a++) {
      if (cCnt[a] === 0) continue;
      const ra = slotRadius[a];
      for (let b = a + 1; b < M; b++) {
        if (cCnt[b] === 0) continue;
        const dx = cSumX[a] - cSumX[b];
        const dy = cSumY[a] - cSumY[b];
        const dz = is3D ? cSumZ[a] - cSumZ[b] : 0;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const pairMinSep = Math.max(sepFloor, (ra + slotRadius[b]) * 1.38);
        if (dist < pairMinSep) {
          const push = ((pairMinSep - dist) / dist) * sepK;
          if (a === 0) {
            // Root's cluster stays anchored at the center; push neighboring clusters outward around it
            cPushX[b] -= dx * push * 1.25;
            cPushY[b] -= dy * push * 1.25;
            cPushZ[b] -= dz * push * 1.25;
          } else {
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
  }

  // Soft global center gravity + cluster cohesion + velocity integration
  const centerK = 0.009 * alpha;
  const cohesionK = 0.026 * alpha;
  const damping = 0.76;
  const maxSpeed = 30;
  const slotLen = clusterToSlot.length;

  for (let i = 0; i < N; i++) {
    if (i === rootIdx) {
      posX[i] *= 0.85;
      posY[i] *= 0.85;
      posZ[i] *= 0.85;
      velX[i] = 0;
      velY[i] = 0;
      velZ[i] = 0;
      continue;
    }

    const x = posX[i];
    const y = posY[i];
    const z = is3D ? posZ[i] : 0;

    // During incremental patches, already-settled existing stars start at their exact coordinates
    // and smoothly force-adjust with gentle mobility (0.35x) instead of jumping or resetting,
    // while newly added or directly linked stars move at full mobility (1.0x).
    const isWarmExisting = pinnedMask !== null && pinnedMask[i] === 1;
    const mobility = isWarmExisting ? 0.35 : 1.0;
    const nodeMaxSpeed = isWarmExisting ? 6 : maxSpeed;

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

    let vx = (velX[i] * mobility + ax * mobility) * damping;
    let vy = (velY[i] * mobility + ay * mobility) * damping;
    let vz = is3D ? (velZ[i] * mobility + az * mobility) * damping : 0;

    const speedSq = vx * vx + vy * vy + vz * vz;
    if (speedSq > nodeMaxSpeed * nodeMaxSpeed) {
      const s = nodeMaxSpeed / Math.sqrt(speedSq);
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

const PRESETTLE_NODE_THRESHOLD = 5_000;

function preSettleTicks(maxTicks: number, minAlpha = 0.008): void {
  for (let t = 0; t < maxTicks && alpha > minAlpha; t++) {
    stepPhysics();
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

  // Run Louvain community detection before seeding layout positions
  const comm = detectCommunities(N, edges, edgeFlags, rootIdx);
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

  initializeClusterPositions(
    msg.distances,
    msg.followerCounts,
    comm.clusterSizes,
    comm.rootClusterIds,
    comm.rootClusterShares
  );
  alpha = 1.0;
  lastEmitMs = 0;
  if (N > PRESETTLE_NODE_THRESHOLD) {
    // Large graphs: pre-settle offscreen inside the worker using O(N) grid repulsion
    // (~60ms at 25k, ~220ms at 100k, ~500ms at 370k) and deliver one clean settled frame with zero choppy stepping.
    preSettleTicks(N > 150_000 ? 32 : N > 40_000 ? 55 : 65, 0.01);
    alpha = 0;
    emitPositions(true);
  } else {
    // Small/medium graphs: warm up 10 ticks so it starts organic, then settle at silky 60fps.
    if (N > 1) preSettleTicks(10, 0.02);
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

      buildClusterSlots(msg.clusterSizes);

      if (!msg.hasChanges || N <= 1) {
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
    case "setMode": {
      if (is3D === msg.is3D) break;
      pinnedMask = null;
      is3D = msg.is3D;
      if (N === 0) break;
      if (is3D && N > 1) {
        // Spread cluster bands cleanly along Z when transitioning 2D -> 3D (keeping root's cluster centered at z=0)
        const M = Math.max(1, majorClusterCount);
        const slotLen = clusterToSlot.length;
        for (let i = 0; i < N; i++) {
          if (i === rootIdx) continue;
          const c = clusterIds[i];
          const s = c < slotLen ? clusterToSlot[c] : -1;
          const bandZ = s <= 0 ? 0 : (((s - 0.5) / Math.max(1, M - 1)) - 0.5) * 210 * layoutScale;
          posZ[i] = bandZ + Math.sin(i * 1.6180339) * 35 * layoutScale;
        }
      }
      if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 0.55;
        preSettleTicks(30, 0.015);
        alpha = 0;
        emitPositions(true);
      } else {
        alpha = Math.max(alpha, 0.55);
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
