import type { SpotlightConnectionsResult, VisualGraphPayload } from "../worker/protocol";
import { formatDisplayName, hasRealDisplayName } from "../utils/coolName";
import { getSocialDistanceIndicator, type SocialDistanceIndicator } from "../ui/badge";
import { AvatarCache, type CachedAvatarSprite } from "./avatarCache";
import { computeRootClusterShares } from "./community";
import {
  DEFAULT_SPOTLIGHT_FILTER,
  resolveInitialSpotlightFilter,
  selectSpotlightConnections,
  type SpotlightFilter,
} from "./spotlightFilter";
import {
  VIEWPORT_PREFETCH_MAX_BATCH,
  VIEWPORT_PREFETCH_SMALL_SCREEN_MAX,
  computeViewportPrefetchWaveBudget,
  selectViewportMissingProfiles,
  type ViewportMissingCandidate,
} from "./viewportProfilePrefetch";
import {
  BRIDGE_EDGE_RGB,
  CLUSTER_OTHER_CSS,
  CLUSTER_PALETTE_CSS,
  DISTANCE_PALETTE_CSS,
  DISTANCE_PALETTE_RGB,
  EDGE_INCOMING_CSS,
  EDGE_MUTUAL_CSS,
  EDGE_OUTGOING_CSS,
  colorForClusterCss,
  colorForClusterRgb,
  computeFollowerStarSize,
  distanceBrilliance,
  rgbTupleToCss,
  shadeColorByDistance,
} from "./palette";

// High-performance WebGL1/2 3D & 2D network graph renderer with soft cluster nebula halos,
// click-to-highlight directed edge inspection, circular Canvas2D avatars, and macro cluster labels.

export {
  CLUSTER_PALETTE_CSS,
  DISTANCE_PALETTE_CSS,
  DISTANCE_PALETTE_RGB,
  EDGE_INCOMING_CSS,
  EDGE_MUTUAL_CSS,
  EDGE_OUTGOING_CSS,
};

export type GraphColorMode = "clusters" | "distance";

export type LiveSparkleIconKind =
  | "reaction"
  | "reply"
  | "zap"
  | "repost"
  | "follow"
  | "unfollow"
  | "mute"
  | "note";

export interface LiveSparkleIcon {
  kind: LiveSparkleIconKind;
  emoji?: string;
  emojiUrl?: string;
}

export type { SpotlightFilter };

export interface SpotlightSummary {
  index: number;
  pubKey: string;
  name: string;
  isPlaceholder: boolean;
  picture?: string;
  followingCount: number;
  clusterId: number;
  clusterLabel: string;
  mutualCount: number;
  outgoingCount: number;
  incomingCount: number;
  filter: SpotlightFilter;
}

export interface ClusterSummary {
  id: number;
  size: number;
  label: string;
  colorCss: string;
}

export interface VoidReturnIndicator {
  /** Normalized screen-space 2D direction (+x right, +y down) pointing toward the shortest turn back to the graph. */
  dirX: number;
  dirY: number;
  /** Screen-space rotation angle in radians (0 = right, +pi/2 = down, -pi/2 = up, pi = left). */
  angle: number;
  /** World-space point on the graph in that direction (for click-to-turn). */
  targetX: number;
  targetY: number;
  targetZ: number;
}

export interface CameraBasis3D {
  fx: number;
  fy: number;
  fz: number;
  rx: number;
  ry: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
}

/**
 * Pure 3D orbit two-finger pinch-zoom + pan (and scroll-to-cursor zoom) step:
 * scales orbit `distance`, pins the world point on the target plane under `(ndcX, ndcY)`,
 * and pans `(targetX, targetY, targetZ)` 1:1 with `(dx, dy)` on the camera plane.
 */
export function compute3DOrbitPinchPanStep(params: {
  targetX: number;
  targetY: number;
  targetZ: number;
  distance: number;
  basis: CameraBasis3D;
  factor: number;
  dx: number;
  dy: number;
  ndcX: number;
  ndcY: number;
  width: number;
  height: number;
  max3DRadius: number;
}): { targetX: number; targetY: number; targetZ: number; distance: number } {
  const { basis, factor, dx, dy, ndcX, ndcY, width, height, max3DRadius } = params;
  const { rx, ry, rz, ux, uy, uz } = basis;
  const safeH = Math.max(1, height);
  const aspect = Math.max(1, width) / safeH;
  const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);

  const oldHalfH = params.distance * tanHalfFov;
  const oldHalfW = oldHalfH * aspect;
  const distance = Math.max(25, Math.min(max3DRadius, params.distance * factor));
  const newHalfH = distance * tanHalfFov;
  const newHalfW = newHalfH * aspect;

  // Keep the point on the target plane under the pinch midpoint / cursor pinned during zoom
  const zoomShiftR = ndcX * (oldHalfW - newHalfW);
  const zoomShiftU = ndcY * (oldHalfH - newHalfH);
  // 1:1 screen-plane pan for two-finger drag (or right-drag)
  const unitsPerPx = (2 * newHalfH) / safeH;
  const panR = -dx * unitsPerPx;
  const panU = dy * unitsPerPx;

  let targetX = params.targetX + rx * (zoomShiftR + panR) + ux * (zoomShiftU + panU);
  let targetY = params.targetY + ry * (zoomShiftR + panR) + uy * (zoomShiftU + panU);
  let targetZ = params.targetZ + rz * (zoomShiftR + panR) + uz * (zoomShiftU + panU);

  const maxTargetR = max3DRadius * 0.85;
  const tr = Math.hypot(targetX, targetY, targetZ);
  if (tr > maxTargetR && tr > 0) {
    const clamp = maxTargetR / tr;
    targetX *= clamp;
    targetY *= clamp;
    targetZ *= clamp;
  }
  return { targetX, targetY, targetZ, distance };
}

/**
 * Pure screen-to-world unprojection for double-click centering on an arbitrary canvas point
 * (2D orthographic map plane or 3D orbit target plane, clamped inside `max3DRadius`).
 */
export function computeDoubleClickWorldTarget(params: {
  is3D: boolean;
  px: number;
  py: number;
  width: number;
  height: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  distance: number;
  basis?: CameraBasis3D;
  max3DRadius: number;
}): { targetX: number; targetY: number; targetZ: number } {
  const safeW = Math.max(1, params.width);
  const safeH = Math.max(1, params.height);
  const aspect = safeW / safeH;
  const ndcX = (params.px / safeW) * 2 - 1;
  const ndcY = 1 - (params.py / safeH) * 2;

  if (!params.is3D || !params.basis) {
    const halfH = params.distance * 0.52;
    const halfW = halfH * aspect;
    return {
      targetX: params.targetX + ndcX * halfW,
      targetY: params.targetY + ndcY * halfH,
      targetZ: 0,
    };
  }

  const { rx, ry, rz, ux, uy, uz } = params.basis;
  const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
  const halfH = params.distance * tanHalfFov;
  const halfW = halfH * aspect;
  let targetX = params.targetX + rx * (ndcX * halfW) + ux * (ndcY * halfH);
  let targetY = params.targetY + ry * (ndcX * halfW) + uy * (ndcY * halfH);
  let targetZ = params.targetZ + rz * (ndcX * halfW) + uz * (ndcY * halfH);

  const maxTargetR = params.max3DRadius * 0.85;
  const tr = Math.hypot(targetX, targetY, targetZ);
  if (tr > maxTargetR && tr > 0) {
    const clamp = maxTargetR / tr;
    targetX *= clamp;
    targetY *= clamp;
    targetZ *= clamp;
  }
  return { targetX, targetY, targetZ };
}

/**
 * Pure 3D fly-mode two-finger touch gesture step: combines pinch-to-fly along the midpoint ray
 * with simultaneous lateral/vertical strafing, clamped inside `max3DRadius`.
 */
export function compute3DPinchStrafeStep(params: {
  camX: number;
  camY: number;
  camZ: number;
  basis: CameraBasis3D;
  factor: number;
  dx: number;
  dy: number;
  ndcX: number;
  ndcY: number;
  aspect: number;
  max3DRadius: number;
}): { camX: number; camY: number; camZ: number } {
  const { basis, factor, dx, dy, ndcX, ndcY, aspect, max3DRadius } = params;
  const { fx, fy, fz, rx, ry, rz, ux, uy, uz } = basis;
  const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);

  let rayX = fx + rx * (ndcX * tanHalfFov * aspect) + ux * (ndcY * tanHalfFov);
  let rayY = fy + ry * (ndcX * tanHalfFov * aspect) + uy * (ndcY * tanHalfFov);
  let rayZ = fz + rz * (ndcX * tanHalfFov * aspect) + uz * (ndcY * tanHalfFov);
  const rLen = Math.hypot(rayX, rayY, rayZ) || 1;
  rayX /= rLen;
  rayY /= rLen;
  rayZ /= rLen;

  const refDist = Math.max(
    130,
    Math.min(max3DRadius * 0.75, Math.hypot(params.camX, params.camY, params.camZ))
  );
  const pinchStep = (1 - factor) * refDist * 0.95;
  const strafeScale = refDist * 0.0016;

  let camX = params.camX + rayX * pinchStep + (-rx * dx + ux * dy) * strafeScale;
  let camY = params.camY + rayY * pinchStep + (-ry * dx + uy * dy) * strafeScale;
  let camZ = params.camZ + rayZ * pinchStep + (-rz * dx + uz * dy) * strafeScale;

  const r = Math.hypot(camX, camY, camZ);
  if (r > max3DRadius && r > 0) {
    const clamp = max3DRadius / r;
    camX *= clamp;
    camY *= clamp;
    camZ *= clamp;
  }
  return { camX, camY, camZ };
}

/**
 * Pure FPS-style look step for 3D fly mode (pointer-lock mouse movement or hold-drag):
 * positive `dx` turns right (`yaw` decreases), negative `dy` looks up (`pitch` decreases).
 * Clamps extreme single-event spikes that browsers sometimes emit on pointer-lock entry.
 */
export function compute3DFlyLookStep(params: {
  yaw: number;
  pitch: number;
  dx: number;
  dy: number;
  sensitivity?: number;
  maxDeltaPx?: number;
}): { yaw: number; pitch: number } {
  const sens = params.sensitivity ?? 0.0024;
  const cap = params.maxDeltaPx ?? 160;
  const cdx = Math.max(-cap, Math.min(cap, Number.isFinite(params.dx) ? params.dx : 0));
  const cdy = Math.max(-cap, Math.min(cap, Number.isFinite(params.dy) ? params.dy : 0));
  return {
    yaw: params.yaw - cdx * sens,
    pitch: Math.max(-1.45, Math.min(1.45, params.pitch + cdy * sens)),
  };
}

/**
 * In 3D free-fly mode, detects when the viewport is facing empty void (no graph nodes in frustum)
 * and computes the shortest screen-space turning direction to bring the graph back into view.
 */
export function computeVoidReturnDirection(
  positions: Float32Array,
  nodeCount: number,
  mvpMat: Float32Array,
  camX: number,
  camY: number,
  camZ: number,
  basis: CameraBasis3D,
  extraTargets?: readonly { cx: number; cy: number; cz: number }[]
): VoidReturnIndicator | null {
  if (nodeCount <= 0 || positions.length < 3) return null;

  const m0 = mvpMat[0], m1 = mvpMat[1], m2 = mvpMat[2], m3 = mvpMat[3];
  const m4 = mvpMat[4], m5 = mvpMat[5], m6 = mvpMat[6], m7 = mvpMat[7];
  const m8 = mvpMat[8], m9 = mvpMat[9], m10 = mvpMat[10], m11 = mvpMat[11];
  const m12 = mvpMat[12], m13 = mvpMat[13], m14 = mvpMat[14], m15 = mvpMat[15];

  let bestDot = -2;
  let bestX = 0;
  let bestY = 0;
  let bestZ = 0;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let sampleCount = 0;

  const inspectPoint = (x: number, y: number, z: number, includeInCentroid: boolean): boolean => {
    const cw = m3 * x + m7 * y + m11 * z + m15;
    if (cw > 2.0) {
      const invW = 1 / cw;
      const ndcX = (m0 * x + m4 * y + m8 * z + m12) * invW;
      const ndcY = (m1 * x + m5 * y + m9 * z + m13) * invW;
      const ndcZ = (m2 * x + m6 * y + m10 * z + m14) * invW;
      if (Math.abs(ndcX) <= 1.02 && Math.abs(ndcY) <= 1.02 && ndcZ >= -1.0 && ndcZ <= 1.0) {
        return true;
      }
    }
    if (includeInCentroid) {
      sumX += x;
      sumY += y;
      sumZ += z;
      sampleCount++;
    }
    const dx = x - camX;
    const dy = y - camY;
    const dz = z - camZ;
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-3) {
      const dot = (dx * basis.fx + dy * basis.fy + dz * basis.fz) / len;
      if (dot > bestDot) {
        bestDot = dot;
        bestX = x;
        bestY = y;
        bestZ = z;
      }
    }
    return false;
  };

  if (extraTargets) {
    for (let i = 0; i < extraTargets.length; i++) {
      const t = extraTargets[i];
      if (inspectPoint(t.cx, t.cy, t.cz, false)) return null;
    }
  }

  const maxIdx = Math.min(nodeCount, Math.floor(positions.length / 3));
  const step = maxIdx <= 1200 ? 1 : Math.max(1, Math.floor(maxIdx / 512));
  for (let i = 0; i < maxIdx; i += step) {
    const o = i * 3;
    if (inspectPoint(positions[o], positions[o + 1], positions[o + 2], true)) {
      return null;
    }
  }

  if (sampleCount === 0 || bestDot <= -1.5) return null;

  const centX = sumX / sampleCount;
  const centY = sumY / sampleCount;
  const centZ = sumZ / sampleCount;

  // Point at the nearest graph edge when turning slightly brings it into view;
  // when the entire graph is well behind the camera, aim steadily at the graph centroid.
  const useNearestEdge = bestDot > -0.35;
  const targetX = useNearestEdge ? bestX : centX;
  const targetY = useNearestEdge ? bestY : centY;
  const targetZ = useNearestEdge ? bestZ : centZ;

  const dx = targetX - camX;
  const dy = targetY - camY;
  const dz = targetZ - camZ;
  const vx = dx * basis.rx + dy * basis.ry + dz * basis.rz;
  const vy = dx * basis.ux + dy * basis.uy + dz * basis.uz;
  let dirX = vx;
  let dirY = -vy;
  const len2D = Math.hypot(dirX, dirY);
  if (len2D < 1e-4) {
    dirX = 1;
    dirY = 0;
  } else {
    dirX /= len2D;
    dirY /= len2D;
  }

  return {
    dirX,
    dirY,
    angle: Math.atan2(dirY, dirX),
    targetX,
    targetY,
    targetZ,
  };
}

function truncateCodePoints(str: string, maxChars: number): string {
  const chars = Array.from(str);
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("").trimEnd() + "…" : str;
}

export interface IncrementalGraphPatchPlan {
  seedPositions: Float32Array;
  clusterIds: Uint16Array;
  clusterCount: number;
  clusterSizes: Uint32Array;
  pinnedMask: Uint8Array;
  hasUnpinned: boolean;
  hasChanges: boolean;
  oldIndexForNew: Int32Array;
  addedIndices: number[];
  removedPositions: Array<{ x: number; y: number; z: number }>;
  addedEdges: Array<[number, number]>;
  removedEdges: Array<[number, number]>;
}

/**
 * Checks whether a flat xyz position buffer contains a real, non-degenerate layout rather than
 * uninitialized all-zero buffers or NaN/Infinity values.
 */
export function hasValidLayoutPositions(
  positions: Float32Array,
  nodeCount: number,
  rootIndex: number,
  is3D: boolean
): boolean {
  if (nodeCount <= 0 || positions.length < nodeCount * 3) return false;
  if (nodeCount === 1) {
    return (
      Number.isFinite(positions[0]) &&
      Number.isFinite(positions[1]) &&
      Number.isFinite(positions[2])
    );
  }
  let nonZeroNonRoot = 0;
  let maxR2 = 0;
  for (let i = 0; i < nodeCount; i++) {
    const o = i * 3;
    const x = positions[o];
    const y = positions[o + 1];
    const z = positions[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    if (i === rootIndex) continue;
    const r2 = x * x + y * y + (is3D ? z * z : 0);
    if (r2 > 1e-4) nonZeroNonRoot++;
    if (r2 > maxR2) maxR2 = r2;
  }
  const nonRootCount = rootIndex >= 0 && rootIndex < nodeCount ? nodeCount - 1 : nodeCount;
  return nonZeroNonRoot >= Math.max(1, Math.ceil(nonRootCount * 0.5)) && maxR2 >= 1;
}

/**
 * Pure incremental diff planner between a settled graph and an updated subgraph for the same root.
 * Preserves exact positions and cluster assignments for all unchanged nodes (`pinnedMask[i] = 1`),
 * seeds newly added nodes near their existing neighbors (`pinnedMask[i] = 0`), and reports added/removed
 * nodes and edges so ONLY changed elements animate instead of restarting the whole graph.
 */
export function planIncrementalGraphPatch(
  prevData: Pick<
    VisualGraphPayload,
    "nodeCount" | "rootIndex" | "pubKeys" | "edgeCount" | "edges" | "pubKeyToIndex"
  >,
  prevPositions: Float32Array,
  prevClusterIds: Uint16Array,
  prevClusterCount: number,
  nextData: Pick<
    VisualGraphPayload,
    "nodeCount" | "rootIndex" | "pubKeys" | "edgeCount" | "edges" | "pubKeyToIndex"
  >,
  is3D: boolean
): IncrementalGraphPatchPlan | null {
  const prevN = prevData.nodeCount;
  const nextN = nextData.nodeCount;
  if (prevN <= 0 || nextN <= 0) return null;
  if (prevPositions.length !== prevN * 3 || prevClusterIds.length !== prevN) return null;
  if (prevN > 1 && prevClusterCount <= 0) return null;
  if (!hasValidLayoutPositions(prevPositions, prevN, prevData.rootIndex, is3D)) return null;

  const prevRootPk = prevData.pubKeys[prevData.rootIndex]?.toLowerCase();
  const nextRootPk = nextData.pubKeys[nextData.rootIndex]?.toLowerCase();
  if (!prevRootPk || prevRootPk !== nextRootPk) return null;

  const ratio = Math.max(prevN, nextN) / Math.max(1, Math.min(prevN, nextN));
  if (ratio > 2.5) return null;

  let prevMap: ReadonlyMap<string, number>;
  if (prevData.pubKeyToIndex) {
    prevMap = prevData.pubKeyToIndex;
  } else {
    const built = new Map<string, number>();
    for (let i = 0; i < prevN; i++) {
      built.set(prevData.pubKeys[i].toLowerCase(), i);
    }
    prevMap = built;
  }

  const oldIndexForNew = new Int32Array(nextN).fill(-1);
  const newIndexForOld = new Int32Array(prevN).fill(-1);
  const pinnedMask = new Uint8Array(nextN);
  const seedPositions = new Float32Array(nextN * 3);
  const clusterIds = new Uint16Array(nextN);
  const keptOld = new Uint8Array(prevN);

  let overlap = 0;
  const addedIndices: number[] = [];

  for (let i = 0; i < nextN; i++) {
    const pk = nextData.pubKeys[i].toLowerCase();
    const oldIdx = prevMap.get(pk);
    if (oldIdx !== undefined) {
      oldIndexForNew[i] = oldIdx;
      newIndexForOld[oldIdx] = i;
      keptOld[oldIdx] = 1;
      pinnedMask[i] = 1;
      seedPositions[i * 3] = prevPositions[oldIdx * 3];
      seedPositions[i * 3 + 1] = prevPositions[oldIdx * 3 + 1];
      seedPositions[i * 3 + 2] = prevPositions[oldIdx * 3 + 2];
      clusterIds[i] = prevClusterIds[oldIdx];
      overlap++;
    } else {
      addedIndices.push(i);
    }
  }

  if (overlap < Math.min(prevN, nextN) * 0.5) return null;

  const removedPositions: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i < prevN; i++) {
    if (keptOld[i] === 0 && removedPositions.length < 48) {
      removedPositions.push({
        x: prevPositions[i * 3],
        y: prevPositions[i * 3 + 1],
        z: prevPositions[i * 3 + 2],
      });
    }
  }

  // Seed newly added nodes near the centroid of their already-pinned neighbors
  if (addedIndices.length > 0) {
    const sumX = new Float64Array(nextN);
    const sumY = new Float64Array(nextN);
    const sumZ = new Float64Array(nextN);
    const cnt = new Uint32Array(nextN);
    const inheritedCluster = new Int32Array(nextN).fill(-1);

    const nextE = nextData.edgeCount;
    for (let e = 0; e < nextE; e++) {
      const u = nextData.edges[e * 2];
      const v = nextData.edges[e * 2 + 1];
      const uPinned = pinnedMask[u] === 1;
      const vPinned = pinnedMask[v] === 1;
      if (!uPinned && vPinned) {
        sumX[u] += seedPositions[v * 3];
        sumY[u] += seedPositions[v * 3 + 1];
        sumZ[u] += seedPositions[v * 3 + 2];
        cnt[u]++;
        if (inheritedCluster[u] === -1 && v !== nextData.rootIndex) {
          inheritedCluster[u] = clusterIds[v];
        }
      } else if (uPinned && !vPinned) {
        sumX[v] += seedPositions[u * 3];
        sumY[v] += seedPositions[u * 3 + 1];
        sumZ[v] += seedPositions[u * 3 + 2];
        cnt[v]++;
        if (inheritedCluster[v] === -1 && u !== nextData.rootIndex) {
          inheritedCluster[v] = clusterIds[u];
        }
      }
    }

    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < addedIndices.length; k++) {
      const i = addedIndices[k];
      const angle = goldenAngle * (i + 1);
      const jitter = 18 + (k % 5) * 6;
      const jx = Math.cos(angle) * jitter;
      const jy = Math.sin(angle) * jitter;
      const jz = is3D ? Math.sin(angle * 1.7) * jitter * 0.7 : 0;
      if (cnt[i] > 0) {
        seedPositions[i * 3] = sumX[i] / cnt[i] + jx;
        seedPositions[i * 3 + 1] = sumY[i] / cnt[i] + jy;
        seedPositions[i * 3 + 2] = sumZ[i] / cnt[i] + jz;
      } else {
        const r = nextData.rootIndex;
        seedPositions[i * 3] = seedPositions[r * 3] + jx * 2.5;
        seedPositions[i * 3 + 1] = seedPositions[r * 3 + 1] + jy * 2.5;
        seedPositions[i * 3 + 2] = seedPositions[r * 3 + 2] + jz * 2.5;
      }
      clusterIds[i] = inheritedCluster[i] >= 0 ? inheritedCluster[i] : 0;
    }
  }

  const clusterCount = Math.max(1, prevClusterCount);
  const clusterSizes = new Uint32Array(clusterCount);
  for (let i = 0; i < nextN; i++) {
    const c = clusterIds[i];
    if (c < clusterCount) clusterSizes[c]++;
  }

  // Diff edges in O(prevE + nextE) using numeric packed keys in next-index space.
  // On large bulk node-limit resizes, skip the expensive edge Set diff since comets are suppressed past 16 edges.
  const addedEdges: Array<[number, number]> = [];
  const removedEdges: Array<[number, number]> = [];
  const shouldDiffEdges =
    (addedIndices.length === 0 && overlap === prevN) ||
    (prevData.edgeCount <= 50_000 && nextData.edgeCount <= 50_000);

  if (shouldDiffEdges) {
    const prevEdgeKeys = new Set<number>();
    const nextEdgeKeys = new Set<number>();
    const stride = nextN + 1;

    for (let e = 0; e < prevData.edgeCount; e++) {
      const nu = newIndexForOld[prevData.edges[e * 2]];
      const nv = newIndexForOld[prevData.edges[e * 2 + 1]];
      if (nu >= 0 && nv >= 0) {
        const a = nu < nv ? nu : nv;
        const b = nu < nv ? nv : nu;
        prevEdgeKeys.add(a * stride + b);
      }
    }

    for (let e = 0; e < nextData.edgeCount; e++) {
      const nu = nextData.edges[e * 2];
      const nv = nextData.edges[e * 2 + 1];
      const a = nu < nv ? nu : nv;
      const b = nu < nv ? nv : nu;
      const key = a * stride + b;
      nextEdgeKeys.add(key);
      if (!prevEdgeKeys.has(key) && addedEdges.length < 32) {
        addedEdges.push([nu, nv]);
      }
    }

    if (prevEdgeKeys.size > 0) {
      for (let e = 0; e < prevData.edgeCount && removedEdges.length < 32; e++) {
        const nu = newIndexForOld[prevData.edges[e * 2]];
        const nv = newIndexForOld[prevData.edges[e * 2 + 1]];
        if (nu >= 0 && nv >= 0) {
          const a = nu < nv ? nu : nv;
          const b = nu < nv ? nv : nu;
          if (!nextEdgeKeys.has(a * stride + b)) {
            removedEdges.push([nu, nv]);
          }
        }
      }
    }
  }

  const hasChanges =
    addedIndices.length > 0 ||
    removedPositions.length > 0 ||
    addedEdges.length > 0 ||
    removedEdges.length > 0;

  return {
    seedPositions,
    clusterIds,
    clusterCount,
    clusterSizes,
    pinnedMask,
    hasUnpinned: addedIndices.length > 0,
    hasChanges,
    oldIndexForNew,
    addedIndices,
    removedPositions,
    addedEdges,
    removedEdges,
  };
}

export interface CameraZoomBounds {
  overviewDistance: number;
  max2DDistance: number;
  max3DRadius: number;
  perspectiveFar: number;
  orthoHalfDepth: number;
}

export function computeCameraZoomBounds(params: {
  nodeCount: number;
  graphHalfWidth: number;
  graphHalfHeight: number;
  graphRadius: number;
  aspect: number;
}): CameraZoomBounds {
  const N = Math.max(1, params.nodeCount);
  const scale = Math.max(1, Math.pow(N / 450, 0.36));
  const heuristicOverview = 590 * scale;
  const safeAspect = Math.max(0.4, params.aspect || 1);
  // 2D ortho maps halfH = distance * 0.52, halfW = halfH * aspect.
  const fitH = params.graphHalfHeight > 0 ? (params.graphHalfHeight * 1.18) / 0.52 : 0;
  const fitW = params.graphHalfWidth > 0 ? (params.graphHalfWidth * 1.18) / (0.52 * safeAspect) : 0;
  const overviewDistance = Math.max(heuristicOverview, fitH, fitW);
  const extent = Math.max(params.graphRadius, params.graphHalfWidth, params.graphHalfHeight, 300);
  const max2DDistance = Math.max(12_000, overviewDistance * 5.0, extent * 8.0);
  const max3DRadius = Math.max(16_000, overviewDistance * 6.0, extent * 10.0);
  const perspectiveFar = Math.max(24_000, max3DRadius * 2.5 + extent * 2.0);
  const orthoHalfDepth = Math.max(4_000, extent * 2.5);
  return {
    overviewDistance,
    max2DDistance,
    max3DRadius,
    perspectiveFar,
    orthoHalfDepth,
  };
}

function colorForDistance(d: number): [number, number, number] {
  return DISTANCE_PALETTE_RGB[Math.min(d, DISTANCE_PALETTE_RGB.length - 1)];
}

/**
 * Unified dimming multipliers applied to non-spotlighted background graph layers
 * when a user's directed links are shown, keeping the whole graph softly visible
 * for spatial context while spotlighted connections pop cleanly in the foreground.
 */
export const SPOTLIGHT_DIM = {
  haloAlphaScale: 0.44,
  edgeColorScale: 0.65,
  edgeAlphaScale: 0.34,
  nodeColorScale: 0.60,
  nodeAlphaScale: 0.42,
  nodeFallbackAlphaScale: 0.34,
  avatarAlphaScale: 0.32,
  labelAlphaScale: 0.38,
  liveColorScale: 0.65,
  liveAlphaScale: 0.28,
} as const;

const HALO_VERT = `
precision mediump float;
attribute vec3 aCenter;
attribute vec2 aCorner;
attribute float aRadius;
attribute vec3 aColor;
attribute float aAlpha;

uniform mat4 uMVP;
uniform float uProjX;
uniform float uProjY;
uniform float uIs3D;

varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec4 clip = uMVP * vec4(aCenter, 1.0);
  if (uIs3D > 0.5 && clip.w <= 2.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = aCorner;
    vColor = aColor;
    vAlpha = 0.0;
    return;
  }
  clip.x += aCorner.x * aRadius * uProjX;
  clip.y += aCorner.y * aRadius * uProjY;
  gl_Position = clip;
  vUv = aCorner;
  vColor = aColor;
  vAlpha = aAlpha;
}
`;

const HALO_FRAG = `
precision mediump float;
varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;

void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float t = 1.0 - r2;
  float falloff = t * t * t;
  gl_FragColor = vec4(vColor, falloff * vAlpha);
}
`;

const NODE_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec4 aColor;
attribute float aSize;
attribute float aHighlight;

uniform mat4 uMVP;
uniform float uPixelRatio;
uniform float uPointScale;
uniform float uIs3D;
uniform float uMinPointSize;

varying vec3 vColor;
varying float vBrilliance;
varying float vHighlight;
varying float vDepthFade;
varying float vPointSize;

void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  if (uIs3D > 0.5 && clip.w <= 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vColor = aColor.rgb;
    vBrilliance = 0.0;
    vHighlight = 0.0;
    vDepthFade = 0.0;
    vPointSize = 0.0;
    return;
  }
  float clipBound = uIs3D > 0.5 ? clip.w * 1.12 : 1.12;
  if (abs(clip.x) > clipBound || abs(clip.y) > clipBound) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vColor = aColor.rgb;
    vBrilliance = 0.0;
    vHighlight = 0.0;
    vDepthFade = 0.0;
    vPointSize = 0.0;
    return;
  }
  gl_Position = clip;
  float invW = uIs3D > 0.5 ? (1.0 / max(clip.w, 12.0)) : 1.0;
  float ps = uIs3D > 0.5
    ? aSize * uPointScale * uPixelRatio * invW
    : aSize * uPointScale * uPixelRatio;
  if (aHighlight > 1.5) ps *= 1.48;
  else if (aHighlight > 0.5) ps *= 1.24;
  float clampedPs = clamp(ps, uMinPointSize * uPixelRatio, 38.0 * uPixelRatio);
  gl_PointSize = clampedPs;
  // Pass logical CSS pixel size so NODE_FRAG's fast polynomial path (<= 4.2) fires on Retina displays too.
  vPointSize = clampedPs / max(uPixelRatio, 1.0);
  vColor = aColor.rgb;
  vBrilliance = aColor.a;
  vHighlight = aHighlight;
  vDepthFade = uIs3D > 0.5 ? clamp(1.28 - clip.w * 0.00052, 0.42, 1.0) : 1.0;
}
`;

const NODE_FRAG = `
precision mediump float;
varying vec3 vColor;
varying float vBrilliance;
varying float vHighlight;
varying float vDepthFade;
varying float vPointSize;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;

  // Fast polynomial glow path for tiny distant background stars (skips sqrt/exp on 90%+ of 100k stars)
  if (vPointSize <= 4.2 && vHighlight < 0.5) {
    float bright = vBrilliance;
    float falloff = 1.0 - r2;
    vec3 starCol = mix(vColor, vec3(1.0, 0.99, 1.0), falloff * falloff * mix(0.10, 0.72, bright));
    float alpha = falloff * 0.92 * bright * vDepthFade;
    if (vHighlight < -0.5) {
      starCol *= ${SPOTLIGHT_DIM.nodeColorScale.toFixed(3)};
      alpha *= ${SPOTLIGHT_DIM.nodeAlphaScale.toFixed(3)};
    }
    gl_FragColor = vec4(starCol, alpha);
    return;
  }

  float r = sqrt(r2);
  // Crisp luminous ring for spotlighted / root / selected stars
  if (vHighlight > 0.5) {
    float coreR = 0.68;
    if (r > coreR) {
      float ring = smoothstep(1.0, coreR, r);
      vec3 ringCol = vHighlight > 1.5 ? vec3(1.0, 1.0, 1.0) : mix(vColor, vec3(1.0), 0.62);
      gl_FragColor = vec4(ringCol, ring * 0.78);
      return;
    }
    p /= coreR;
    r2 = dot(p, p);
    r = sqrt(r2);
  }

  // Luminous star-like dot: distance-weighted brilliance (1° pops bright on top; 2°/3°/4° step down cleanly)
  float core = smoothstep(0.56, 0.08, r);
  float disc = smoothstep(0.84, 0.34, r);
  float corona = exp(-r2 * 3.5);
  float bright = vHighlight > 0.5 ? 1.0 : vBrilliance;
  float coreMix = core * mix(0.10, 0.94, bright);
  vec3 starCol = mix(vColor, vec3(1.0, 0.99, 1.0), coreMix);
  float alpha = max(disc * 0.96, corona * 0.58) * bright * vDepthFade;
  if (vHighlight < -0.5) {
    starCol *= ${SPOTLIGHT_DIM.nodeColorScale.toFixed(3)};
    alpha *= ${SPOTLIGHT_DIM.nodeAlphaScale.toFixed(3)};
  }
  gl_FragColor = vec4(starCol, alpha);
}
`;

const EDGE_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec3 aColor;
attribute float aAlpha;

uniform mat4 uMVP;
varying vec3 vColor;
varying float vAlpha;

void main() {
  gl_Position = uMVP * vec4(aPos, 1.0);
  vColor = aColor;
  vAlpha = aAlpha;
}
`;

const EDGE_FRAG = `
precision mediump float;
uniform float uColorScale;
uniform float uAlphaScale;
varying vec3 vColor;
varying float vAlpha;

void main() {
  gl_FragColor = vec4(vColor * uColorScale, vAlpha * uAlphaScale);
}
`;

const PARTICLE_VERT = `
precision mediump float;
attribute vec3 aSrc;
attribute vec3 aDst;
attribute float aPhase;
attribute vec3 aColor;

uniform mat4 uMVP;
uniform float uTime;
uniform float uPixelRatio;
uniform float uIs3D;
uniform float uPointScale;
uniform float uAlphaScale;
uniform float uSpeed;

varying vec3 vColor;
varying float vAlpha;

void main() {
  float t = fract(aPhase + uTime * uSpeed);
  vec3 pos = mix(aSrc, aDst, t);
  vec4 clip = uMVP * vec4(pos, 1.0);
  gl_Position = clip;
  float fade = sin(t * 3.14159265);
  float sz = uIs3D > 0.5
    ? (1.85 * uPointScale * uPixelRatio) / max(clip.w, 16.0)
    : 3.1 * uPixelRatio;
  gl_PointSize = clamp(sz, 1.6 * uPixelRatio, 8.0 * uPixelRatio);
  vColor = mix(aColor, vec3(1.0), 0.42);
  vAlpha = fade * uAlphaScale;
}
`;

const PARTICLE_FRAG = `
precision mediump float;
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float glow = (1.0 - r2);
  gl_FragColor = vec4(vColor, glow * glow * vAlpha);
}
`;

const TWINKLE_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec3 aColor;
attribute float aAge;
attribute float aScale;

uniform mat4 uMVP;
uniform float uPixelRatio;

varying vec3 vColor;
varying float vAge;

void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  gl_Position = clip;
  float pulse = 0.82 + 0.36 * sin(min(1.0, aAge * 2.2) * 3.14159265);
  gl_PointSize = clamp(aScale * 54.0 * pulse * uPixelRatio, 36.0 * uPixelRatio, 78.0 * uPixelRatio);
  vColor = aColor;
  vAge = aAge;
}
`;

const TWINKLE_FRAG = `
precision mediump float;
uniform float uAlphaScale;
varying vec3 vColor;
varying float vAge;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float r = sqrt(r2);

  float env = vAge < 0.12
    ? (vAge / 0.12)
    : pow(max(0.0, 1.0 - (vAge - 0.12) / 0.88), 1.6);
  float shimmer = 0.84 + 0.16 * sin(vAge * 19.0);

  // Blazing pure-white star core
  float core = exp(-r2 * 20.0) * 1.65;
  // Crisp 4-point star diffraction spikes + softer diagonal cross
  float spikeMain = (exp(-abs(p.y) * 17.0) * exp(-abs(p.x) * 2.6)
                   + exp(-abs(p.x) * 17.0) * exp(-abs(p.y) * 2.6)) * 1.2;
  vec2 d45 = vec2(p.x + p.y, p.x - p.y) * 0.7071;
  float spikeDiag = (exp(-abs(d45.y) * 22.0) * exp(-abs(d45.x) * 4.8)
                   + exp(-abs(d45.x) * 22.0) * exp(-abs(d45.y) * 4.8)) * 0.45;
  // Expanding ripple shockwave ring (clearly visible even zoomed all the way out)
  float ringR = 0.12 + vAge * 0.82;
  float ring = exp(-pow((r - ringR) * 14.0, 2.0)) * (1.0 - vAge) * 0.90;

  float intensity = (core + (spikeMain + spikeDiag) * shimmer + ring) * env;
  vec3 col = mix(vColor, vec3(1.0, 1.0, 1.0), clamp(core * 0.75 + spikeMain * 0.52, 0.0, 1.0));
  gl_FragColor = vec4(col, clamp(intensity, 0.0, 1.0) * uAlphaScale);
}
`;

const COMET_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec3 aColor;
attribute float aAlpha;

uniform mat4 uMVP;
uniform float uPixelRatio;

varying vec3 vColor;
varying float vAlpha;

void main() {
  gl_Position = uMVP * vec4(aPos, 1.0);
  gl_PointSize = clamp(28.0 * uPixelRatio, 22.0 * uPixelRatio, 36.0 * uPixelRatio);
  vColor = aColor;
  vAlpha = aAlpha;
}
`;

const COMET_FRAG = `
precision mediump float;
uniform float uAlphaScale;
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;

  float halo = exp(-r2 * 4.0) * 0.56;
  float outerGlow = exp(-r2 * 1.7) * 0.22;
  float glint = (exp(-abs(p.y) * 18.0) * exp(-abs(p.x) * 3.8)
               + exp(-abs(p.x) * 18.0) * exp(-abs(p.y) * 3.8)) * 0.24;
  float intensity = (halo + outerGlow + glint) * vAlpha;
  vec3 col = mix(vColor, vec3(1.0, 1.0, 1.0), clamp(glint * 0.35 + halo * 0.12, 0.0, 0.35));
  gl_FragColor = vec4(col, clamp(intensity, 0.0, 0.78) * uAlphaScale);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error("Failed to create shader");
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`Shader compile error: ${log}`);
  }
  return s;
}

function linkProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

// Column-major 4x4 matrix math (zero allocations).
function mat4Multiply(out: Float32Array, a: Float32Array, b: Float32Array): void {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

function mat4Perspective(out: Float32Array, fovRad: number, aspect: number, near: number, far: number): void {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
}

function mat4Ortho(out: Float32Array, left: number, right: number, bottom: number, top: number, near: number, far: number): void {
  out.fill(0);
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  out[10] = -2 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
}

function mat4LookAt(
  out: Float32Array,
  ex: number, ey: number, ez: number,
  tx: number, ty: number, tz: number
): void {
  let zx = ex - tx, zy = ey - ty, zz = ez - tz;
  const zlen = Math.hypot(zx, zy, zz) || 1;
  zx /= zlen; zy /= zlen; zz /= zlen;

  let xx = zz, xy = 0, xz = -zx;
  let xlen = Math.hypot(xx, xy, xz);
  if (xlen < 1e-5) { xx = 1; xy = 0; xz = 0; xlen = 1; }
  xx /= xlen; xy /= xlen; xz /= xlen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
}

export interface LiveLabelEventRef {
  pubKey: string;
  eventId?: string;
  event?: unknown;
}

export interface RendererCallbacks {
  onHoverNode?: (
    index: number,
    screenX: number,
    screenY: number,
    clusterId: number,
    clusterLabel: string
  ) => void;
  onClickNode?: (index: number, liveEvent?: LiveLabelEventRef) => void;
  onClickBackground?: () => void;
  onDoubleClickNode?: (index: number) => void;
  onSelectionChange?: (index: number) => void;
  onSpotlightChange?: (summary: SpotlightSummary | null) => void;
  onClustersChange?: (clusters: ClusterSummary[]) => void;
  onPointerLockChange?: (locked: boolean) => void;
  canLockPointerOnEmptyClick?: () => boolean;
  onRequestVisibleProfiles?: (pubKeys: string[]) => void;
  onFps?: (fps: number) => void;
}

interface ClusterDisplayInfo {
  id: number;
  size: number;
  label: string;
  isPlaceholder: boolean;
  representativeIndices: number[];
  colorRgb: [number, number, number];
  colorCss: string;
  cx: number;
  cy: number;
  cz: number;
  radius: number;
}

function buildPainterDrawOrder(
  nodeCount: number,
  distances: Uint8Array,
  followerCounts: Uint32Array
): Uint32Array {
  // O(N) counting sort: farthest hops first (6 -> 0), then lowest-to-highest follower hubs on top.
  // Eliminates ~40ms main-thread Uint32Array.sort() stall on 100k graphs.
  const DIST_BUCKETS = 7; // 0..5 + 6 for 6+/unreachable
  const FOLLOWER_BUCKETS = 64;
  const TOTAL_BUCKETS = DIST_BUCKETS * FOLLOWER_BUCKETS;
  const counts = new Uint32Array(TOTAL_BUCKETS);
  const keys = new Uint16Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const d = distances[i];
    const distBucket = d >= 6 ? 0 : 6 - d; // 0 = farthest (drawn first), 6 = root (drawn last/on top)
    const fc = followerCounts[i];
    const fBucket = fc === 0 ? 0 : Math.min(63, Math.floor(Math.log2(fc + 1) * 4));
    const key = distBucket * FOLLOWER_BUCKETS + fBucket;
    keys[i] = key;
    counts[key]++;
  }
  const offsets = new Uint32Array(TOTAL_BUCKETS);
  let acc = 0;
  for (let b = 0; b < TOTAL_BUCKETS; b++) {
    offsets[b] = acc;
    acc += counts[b];
  }
  const order = new Uint32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    order[offsets[keys[i]]++] = i;
  }
  return order;
}

function selectTopHubs(
  indices: readonly number[],
  rootIndex: number,
  distances: Uint8Array,
  followerCounts: Uint32Array,
  k: number
): number[] {
  const n = indices.length;
  if (n <= k) {
    return indices.slice().sort((a, b) => {
      if (a === rootIndex) return -1;
      if (b === rootIndex) return 1;
      const sa = followerCounts[a] + (distances[a] === 1 ? 5000 : 0);
      const sb = followerCounts[b] + (distances[b] === 1 ? 5000 : 0);
      return sb - sa;
    });
  }
  const topIds = new Int32Array(k);
  const topScores = new Float64Array(k);
  let count = 0;
  let cutoff = -Infinity;
  for (let i = 0; i < n; i++) {
    const idx = indices[i];
    const score =
      idx === rootIndex ? Infinity : followerCounts[idx] + (distances[idx] === 1 ? 5000 : 0);
    if (count < k) {
      let pos = count++;
      while (pos > 0 && topScores[pos - 1] < score) {
        topScores[pos] = topScores[pos - 1];
        topIds[pos] = topIds[pos - 1];
        pos--;
      }
      topScores[pos] = score;
      topIds[pos] = idx;
      if (count === k) cutoff = topScores[k - 1];
    } else if (score > cutoff) {
      let pos = k - 1;
      while (pos > 0 && topScores[pos - 1] < score) {
        topScores[pos] = topScores[pos - 1];
        topIds[pos] = topIds[pos - 1];
        pos--;
      }
      topScores[pos] = score;
      topIds[pos] = idx;
      cutoff = topScores[k - 1];
    }
  }
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) out[i] = topIds[i];
  return out;
}

const MAX_HALO_CLUSTERS = 14;
const MAX_INFO_CLUSTERS = 512;
const MAX_LIVE_TWINKLES = 200;
const MAX_LIVE_COMETS = 140;
const COMET_TAIL_SEGMENTS = 10;
const QUAD_CORNERS: [number, number][] = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, -1],
  [1, 1],
  [-1, 1],
];

export class NetworkGraphRenderer {
  private glCanvas: HTMLCanvasElement;
  private labelCanvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D;
  private callbacks: RendererCallbacks;
  private avatarCache: AvatarCache;

  private haloProg: WebGLProgram | null = null;
  private nodeProg: WebGLProgram | null = null;
  private edgeProg: WebGLProgram | null = null;
  private particleProg: WebGLProgram | null = null;
  private twinkleProg: WebGLProgram | null = null;
  private cometProg: WebGLProgram | null = null;

  // GPU buffers
  private haloCenterBuf: WebGLBuffer | null = null;
  private haloCornerBuf: WebGLBuffer | null = null;
  private haloRadiusBuf: WebGLBuffer | null = null;
  private haloColorBuf: WebGLBuffer | null = null;
  private haloAlphaBuf: WebGLBuffer | null = null;

  private nodePosBuf: WebGLBuffer | null = null;
  private nodeColorBuf: WebGLBuffer | null = null;
  private nodeSizeBuf: WebGLBuffer | null = null;
  private nodeHighlightBuf: WebGLBuffer | null = null;
  private nodeIndexBuf: WebGLBuffer | null = null;
  private nodeIndexType = 0;
  private hasUint32Indices = false;
  private nodeDrawOrder: Uint32Array = new Uint32Array(0);
  private pubKeyToIndex: ReadonlyMap<string, number> = new Map<string, number>();

  private edgePosBuf: WebGLBuffer | null = null;
  private edgeColorBuf: WebGLBuffer | null = null;
  private edgeAlphaBuf: WebGLBuffer | null = null;

  private partSrcBuf: WebGLBuffer | null = null;
  private partDstBuf: WebGLBuffer | null = null;
  private partPhaseBuf: WebGLBuffer | null = null;
  private partColorBuf: WebGLBuffer | null = null;

  private twinklePosBuf: WebGLBuffer | null = null;
  private twinkleColorBuf: WebGLBuffer | null = null;
  private twinkleAgeBuf: WebGLBuffer | null = null;
  private twinkleScaleBuf: WebGLBuffer | null = null;

  private cometHeadPosBuf: WebGLBuffer | null = null;
  private cometHeadColorBuf: WebGLBuffer | null = null;
  private cometHeadAlphaBuf: WebGLBuffer | null = null;
  private cometTailPosBuf: WebGLBuffer | null = null;
  private cometTailColorBuf: WebGLBuffer | null = null;
  private cometTailAlphaBuf: WebGLBuffer | null = null;

  // Cached WebGL uniform & attribute locations (eliminates 40+ driver lookups per frame)
  private haloLocs: {
    uMVP: WebGLUniformLocation | null;
    uProjX: WebGLUniformLocation | null;
    uProjY: WebGLUniformLocation | null;
    uIs3D: WebGLUniformLocation | null;
    aCenter: number;
    aCorner: number;
    aRadius: number;
    aColor: number;
    aAlpha: number;
  } | null = null;
  private edgeLocs: {
    uMVP: WebGLUniformLocation | null;
    uColorScale: WebGLUniformLocation | null;
    uAlphaScale: WebGLUniformLocation | null;
    aPos: number;
    aColor: number;
    aAlpha: number;
  } | null = null;
  private partLocs: {
    uMVP: WebGLUniformLocation | null;
    uTime: WebGLUniformLocation | null;
    uPixelRatio: WebGLUniformLocation | null;
    uIs3D: WebGLUniformLocation | null;
    uPointScale: WebGLUniformLocation | null;
    uAlphaScale: WebGLUniformLocation | null;
    uSpeed: WebGLUniformLocation | null;
    aSrc: number;
    aDst: number;
    aPhase: number;
    aColor: number;
  } | null = null;
  private nodeLocs: {
    uMVP: WebGLUniformLocation | null;
    uPixelRatio: WebGLUniformLocation | null;
    uPointScale: WebGLUniformLocation | null;
    uIs3D: WebGLUniformLocation | null;
    uMinPointSize: WebGLUniformLocation | null;
    aPos: number;
    aColor: number;
    aSize: number;
    aHighlight: number;
  } | null = null;
  private cometLocs: {
    uMVP: WebGLUniformLocation | null;
    uPixelRatio: WebGLUniformLocation | null;
    uAlphaScale: WebGLUniformLocation | null;
    aPos: number;
    aColor: number;
    aAlpha: number;
  } | null = null;
  private twinkleLocs: {
    uMVP: WebGLUniformLocation | null;
    uPixelRatio: WebGLUniformLocation | null;
    uAlphaScale: WebGLUniformLocation | null;
    aPos: number;
    aColor: number;
    aAge: number;
    aScale: number;
  } | null = null;

  // Data
  private data: VisualGraphPayload | null = null;
  private positions: Float32Array = new Float32Array(0);
  private hasLayoutPositions = false;
  private hasClusterAssignment = false;
  private nodeColors: Float32Array = new Float32Array(0);
  private nodeSizes: Float32Array = new Float32Array(0);
  private nodeHighlights: Float32Array = new Float32Array(0);

  private edgePos: Float32Array = new Float32Array(0);
  private edgeColors: Float32Array = new Float32Array(0);
  private edgeAlphas: Float32Array = new Float32Array(0);

  // Ambient vs spotlight particles
  private particleCount = 0;
  private partSrc: Float32Array = new Float32Array(0);
  private partDst: Float32Array = new Float32Array(0);
  private partPhase: Float32Array = new Float32Array(0);
  private partColors: Float32Array = new Float32Array(0);
  private partEdgeIdx: Int32Array = new Int32Array(0);
  private partReverse: Uint8Array = new Uint8Array(0);

  // Cluster state
  private clusterIds: Uint16Array = new Uint16Array(0);
  private clusterSizes: Uint32Array = new Uint32Array(0);
  private clusterCount = 0;
  private clusterInfos: ClusterDisplayInfo[] = [];
  private clusterInfoById = new Map<number, ClusterDisplayInfo>();
  private rootClusterIds: Uint16Array = new Uint16Array(0);
  private rootClusterShares: Float32Array = new Float32Array(0);

  // Halo geometry (dynamically resized up to MAX_HALO_CLUSTERS * 6 vertices)
  private haloVertCount = 0;
  private haloCapacity = 0;
  private haloCenters = new Float32Array(0);
  private haloCorners = new Float32Array(0);
  private haloRadii = new Float32Array(0);
  private haloColors = new Float32Array(0);
  private haloAlphas = new Float32Array(0);

  private ensureHaloCapacity(clusterCap: number): void {
    const needed = Math.min(MAX_HALO_CLUSTERS, Math.max(8, clusterCap));
    if (needed <= this.haloCapacity) return;
    this.haloCapacity = needed;
    const verts = needed * 6;
    this.haloCenters = new Float32Array(verts * 3);
    this.haloCorners = new Float32Array(verts * 2);
    this.haloRadii = new Float32Array(verts);
    this.haloColors = new Float32Array(verts * 3);
    this.haloAlphas = new Float32Array(verts);
  }

  // Live Nostr star twinkles & mention shooting comets (pre-allocated pools -> zero GC)
  private activeTwinkles: {
    nodeIdx: number;
    startMs: number;
    durationMs: number;
    calloutUntilMs: number;
    r: number;
    g: number;
    b: number;
    scale: number;
    glyph: string;
    isMention: boolean;
    eventContext?: LiveLabelEventRef;
  }[] = [];
  private activeComets: {
    srcIdx: number;
    dstIdx: number;
    startMs: number;
    durationMs: number;
    r: number;
    g: number;
    b: number;
    bowSign: number;
    glyph: string;
    icon?: LiveSparkleIcon;
  }[] = [];
  private activeLivePillIds = new Set<number>();
  private removedGhosts: {
    x: number;
    y: number;
    z: number;
    startMs: number;
    durationMs: number;
  }[] = [];
  private hadLiveFx = false;
  private twinkleCount = 0;
  private twinklePos = new Float32Array(MAX_LIVE_TWINKLES * 3);
  private twinkleColors = new Float32Array(MAX_LIVE_TWINKLES * 3);
  private twinkleAges = new Float32Array(MAX_LIVE_TWINKLES);
  private twinkleScales = new Float32Array(MAX_LIVE_TWINKLES);

  private cometHeadCount = 0;
  private cometHeadPos = new Float32Array(MAX_LIVE_COMETS * 3);
  private cometHeadColors = new Float32Array(MAX_LIVE_COMETS * 3);
  private cometHeadAlphas = new Float32Array(MAX_LIVE_COMETS);
  private cometHeadIcons: (LiveSparkleIcon | undefined)[] = new Array(MAX_LIVE_COMETS);
  private cometTailVertCount = 0;
  private cometTailPos = new Float32Array(MAX_LIVE_COMETS * COMET_TAIL_SEGMENTS * 2 * 3);
  private cometTailColors = new Float32Array(MAX_LIVE_COMETS * COMET_TAIL_SEGMENTS * 2 * 3);
  private cometTailAlphas = new Float32Array(MAX_LIVE_COMETS * COMET_TAIL_SEGMENTS * 2);

  // Projected screen cache for O(N) fast hit-testing, avatar & label placement
  private screenX: Float32Array = new Float32Array(0);
  private screenY: Float32Array = new Float32Array(0);
  private screenZ: Float32Array = new Float32Array(0);
  private screenR: Float32Array = new Float32Array(0);
  private rawScreenR: Float32Array = new Float32Array(0);
  private defaultDistance = 520;
  private graphCenterX = 0;
  private graphCenterY = 0;
  private graphCenterZ = 0;
  private graphHalfWidth = 0;
  private graphHalfHeight = 0;
  private graphRadius = 0;
  private topLabelIndices: number[] = [];
  private clusterRepIndices: number[] = [];
  private primaryClusterRepCount = 0;
  private topAvatarIndices: number[] = [];
  private pictureNodeIndices: Uint32Array = new Uint32Array(0);
  private liveAddedPictureNodes: number[] = [];
  private liveAddedPictureSet = new Set<number>();
  private viewportRequestedProfiles = new Set<string>();
  private viewportProfileChecked: Uint8Array | null = null;
  private viewportProfileTimer: ReturnType<typeof setTimeout> | null = null;
  private lastViewportCameraSig = "";
  private viewportWaveSig = "";
  private viewportWaveCount = 0;
  private lastViewportVisibleCount = Infinity;
  private lastCameraInputMs = 0;
  private lastLayoutRescanMs = 0;
  private maxNodeSize = 8;
  private fullProjectionDirty = true;
  private lastHoverPickMs = 0;

  // Lazy flat CSR spatial grid for O(1)-cell hit picking & zoomed-in avatar queries on 100k graphs
  private spatialDirty = true;
  private spatialIs3D = false;
  private spatialDim = 32;
  private spatialMinX = -500;
  private spatialMinY = -500;
  private spatialMinZ = -500;
  private spatialCellW = 32;
  private spatialCellH = 32;
  private spatialCellD = 32;
  private spatialInvW = 1 / 32;
  private spatialInvH = 1 / 32;
  private spatialInvD = 1 / 32;
  private spatialCellRadius = 24;
  private spatialOffsets: Int32Array = new Int32Array(0);
  private spatialNodes: Uint32Array = new Uint32Array(0);
  private spatialNonEmptyCells: Int32Array = new Int32Array(0);
  private spatialPicOffsets: Int32Array = new Int32Array(0);
  private spatialPicNodes: Uint32Array = new Uint32Array(0);
  private spatialPicNonEmptyCells: Int32Array = new Int32Array(0);

  // Visual modes & camera state (2D ortho map by default; 3D orbit camera or optional 3D FPS fly mode)
  private is3D = false;
  private flyMode3D = false;
  private pointerLocked = false;
  private pointerLockedAtMs = 0;
  private lastPointerLockExitMs = 0;
  private colorMode: GraphColorMode = "clusters";
  private showParticles = true;
  private showLabels = true;
  private showClusterLabels = false;
  private showAvatars = true;
  private yaw = 0;
  private pitch = 0;
  private distance = 440;
  private targetX = 0;
  private targetY = 0;
  private targetZ = 0;
  private camX = 0;
  private camY = 0;
  private camZ = 440;
  private autoRotate = false;

  // Smooth camera animation goal
  private goalTargetX = 0;
  private goalTargetY = 0;
  private goalTargetZ = 0;
  private goalDistance = 440;
  private goalCamX = 0;
  private goalCamY = 0;
  private goalCamZ = 440;
  private goalYaw = 0;
  private goalPitch = 0;
  private animatingCamera = false;

  // Interaction: calm hover (no label/edge popups) + clickable visible labels/clusters + click-to-focus spotlight
  private hoveredIndex = -1;
  private hoveredLabelIndex = -1;
  private externalHoverIndex = -1;
  private externalHoverPubKey: string | null = null;
  private pinnedLabelMeta: {
    idx: number;
    side: 0 | 1 | 2 | 3;
    anchorR: number;
    showMiniAvatar: boolean;
    liveOverlay?: { css: string; glyph: string; eventContext?: LiveLabelEventRef };
  } | null = null;
  private hoveredClusterId = -1;
  private selectedIndex = -1;
  private spotlightIndex = -1;
  private spotlightPubKey: string | null = null;
  private spotlightNeighbors = new Set<number>();
  private spotlightNeighborDir = new Map<number, 1 | 2 | 3>(); // 1 = mutual, 2 = outgoing, 3 = incoming
  private spotlightLinks: Array<{ u: number; v: number; dir: 1 | 2 | 3 }> = [];
  private spotlightCustomConnections: SpotlightConnectionsResult | null = null;
  private spotlightFilter: SpotlightFilter = { ...DEFAULT_SPOTLIGHT_FILTER };
  private spotlightFilterUserCustomized = false;
  private drawnAvatars: {
    x: number;
    y: number;
    r: number;
    idx: number;
    eventContext?: LiveLabelEventRef;
  }[] = [];
  private drawnLabelBoxes: {
    x: number;
    y: number;
    w: number;
    h: number;
    idx: number;
    side: 0 | 1 | 2 | 3;
    anchorR: number;
    showMiniAvatar: boolean;
    liveOverlay?: { css: string; glyph: string; eventContext?: LiveLabelEventRef };
  }[] = [];
  private voidArrowAlpha = 0;
  private voidArrowAngle = 0;
  private voidArrowHasAngle = false;
  private voidArrowAnimating = false;
  private voidArrowHovered = false;
  private voidArrowPos: {
    x: number;
    y: number;
    r: number;
    targetX: number;
    targetY: number;
    targetZ: number;
  } | null = null;
  private dragging = false;
  private dragButton = 0;
  private dragMoved = false;
  private downPointerX = 0;
  private downPointerY = 0;
  private downHitIndex = -1;
  private downHitLiveEvent: LiveLabelEventRef | undefined = undefined;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private width = 640;
  private height = 420;
  private dpr = 1;
  private glDpr = 1;
  private projMat = new Float32Array(16);
  private viewMat = new Float32Array(16);
  private mvpMat = new Float32Array(16);

  private rafId: number | null = null;
  private startTime = performance.now();
  private fpsFrames = 0;
  private fpsLastCheck = performance.now();
  private lastReportedFps = -1;
  private destroyed = false;
  private webglDirty = true;
  private gpuBuffersDirty = false;
  private staticColorsDirty = false;
  private highlightDirty = false;
  private particlesDirty = false;
  private halosDirty = false;
  private labelsDirty = true;
  private lastLiveOverlayPaintMs = 0;
  private labelWidthCache = new Map<string, number>();
  private avatarAnim = new Map<number, { r: number; alpha: number; img: CachedAvatarSprite }>();
  private animatingAvatars = false;
  private lastFrameTime = performance.now();
  private keysDown = new Set<string>();
  private virtualMoveForward = 0;
  private virtualMoveRight = 0;
  private virtualMoveUp = 0;
  private panVelX = 0;
  private panVelY = 0;
  private panVelZ = 0;

  constructor(
    glCanvas: HTMLCanvasElement,
    labelCanvas: HTMLCanvasElement,
    callbacks: RendererCallbacks
  ) {
    this.glCanvas = glCanvas;
    this.labelCanvas = labelCanvas;
    this.callbacks = callbacks;
    const ctx2d = labelCanvas.getContext("2d");
    if (!ctx2d) throw new Error("2D canvas context unavailable");
    this.ctx2d = ctx2d;

    this.avatarCache = new AvatarCache(() => {
      this.labelsDirty = true;
    });

    this.initWebGL();
    this.bindEvents();
    this.resize();
    this.startLoop();
  }

  private initWebGL(): void {
    try {
      const gl = this.glCanvas.getContext("webgl", {
        antialias: false,
        alpha: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });
      if (!gl) return;
      this.gl = gl;
      this.haloProg = linkProgram(gl, HALO_VERT, HALO_FRAG);
      this.nodeProg = linkProgram(gl, NODE_VERT, NODE_FRAG);
      this.edgeProg = linkProgram(gl, EDGE_VERT, EDGE_FRAG);
      this.particleProg = linkProgram(gl, PARTICLE_VERT, PARTICLE_FRAG);
      this.twinkleProg = linkProgram(gl, TWINKLE_VERT, TWINKLE_FRAG);
      this.cometProg = linkProgram(gl, COMET_VERT, COMET_FRAG);

      this.haloLocs = {
        uMVP: gl.getUniformLocation(this.haloProg, "uMVP"),
        uProjX: gl.getUniformLocation(this.haloProg, "uProjX"),
        uProjY: gl.getUniformLocation(this.haloProg, "uProjY"),
        uIs3D: gl.getUniformLocation(this.haloProg, "uIs3D"),
        aCenter: gl.getAttribLocation(this.haloProg, "aCenter"),
        aCorner: gl.getAttribLocation(this.haloProg, "aCorner"),
        aRadius: gl.getAttribLocation(this.haloProg, "aRadius"),
        aColor: gl.getAttribLocation(this.haloProg, "aColor"),
        aAlpha: gl.getAttribLocation(this.haloProg, "aAlpha"),
      };
      this.edgeLocs = {
        uMVP: gl.getUniformLocation(this.edgeProg, "uMVP"),
        uColorScale: gl.getUniformLocation(this.edgeProg, "uColorScale"),
        uAlphaScale: gl.getUniformLocation(this.edgeProg, "uAlphaScale"),
        aPos: gl.getAttribLocation(this.edgeProg, "aPos"),
        aColor: gl.getAttribLocation(this.edgeProg, "aColor"),
        aAlpha: gl.getAttribLocation(this.edgeProg, "aAlpha"),
      };
      this.partLocs = {
        uMVP: gl.getUniformLocation(this.particleProg, "uMVP"),
        uTime: gl.getUniformLocation(this.particleProg, "uTime"),
        uPixelRatio: gl.getUniformLocation(this.particleProg, "uPixelRatio"),
        uIs3D: gl.getUniformLocation(this.particleProg, "uIs3D"),
        uPointScale: gl.getUniformLocation(this.particleProg, "uPointScale"),
        uAlphaScale: gl.getUniformLocation(this.particleProg, "uAlphaScale"),
        uSpeed: gl.getUniformLocation(this.particleProg, "uSpeed"),
        aSrc: gl.getAttribLocation(this.particleProg, "aSrc"),
        aDst: gl.getAttribLocation(this.particleProg, "aDst"),
        aPhase: gl.getAttribLocation(this.particleProg, "aPhase"),
        aColor: gl.getAttribLocation(this.particleProg, "aColor"),
      };
      this.nodeLocs = {
        uMVP: gl.getUniformLocation(this.nodeProg, "uMVP"),
        uPixelRatio: gl.getUniformLocation(this.nodeProg, "uPixelRatio"),
        uPointScale: gl.getUniformLocation(this.nodeProg, "uPointScale"),
        uIs3D: gl.getUniformLocation(this.nodeProg, "uIs3D"),
        uMinPointSize: gl.getUniformLocation(this.nodeProg, "uMinPointSize"),
        aPos: gl.getAttribLocation(this.nodeProg, "aPos"),
        aColor: gl.getAttribLocation(this.nodeProg, "aColor"),
        aSize: gl.getAttribLocation(this.nodeProg, "aSize"),
        aHighlight: gl.getAttribLocation(this.nodeProg, "aHighlight"),
      };
      this.cometLocs = {
        uMVP: gl.getUniformLocation(this.cometProg, "uMVP"),
        uPixelRatio: gl.getUniformLocation(this.cometProg, "uPixelRatio"),
        uAlphaScale: gl.getUniformLocation(this.cometProg, "uAlphaScale"),
        aPos: gl.getAttribLocation(this.cometProg, "aPos"),
        aColor: gl.getAttribLocation(this.cometProg, "aColor"),
        aAlpha: gl.getAttribLocation(this.cometProg, "aAlpha"),
      };
      this.twinkleLocs = {
        uMVP: gl.getUniformLocation(this.twinkleProg, "uMVP"),
        uPixelRatio: gl.getUniformLocation(this.twinkleProg, "uPixelRatio"),
        uAlphaScale: gl.getUniformLocation(this.twinkleProg, "uAlphaScale"),
        aPos: gl.getAttribLocation(this.twinkleProg, "aPos"),
        aColor: gl.getAttribLocation(this.twinkleProg, "aColor"),
        aAge: gl.getAttribLocation(this.twinkleProg, "aAge"),
        aScale: gl.getAttribLocation(this.twinkleProg, "aScale"),
      };

      this.haloCenterBuf = gl.createBuffer();
      this.haloCornerBuf = gl.createBuffer();
      this.haloRadiusBuf = gl.createBuffer();
      this.haloColorBuf = gl.createBuffer();
      this.haloAlphaBuf = gl.createBuffer();

      this.nodePosBuf = gl.createBuffer();
      this.nodeColorBuf = gl.createBuffer();
      this.nodeSizeBuf = gl.createBuffer();
      this.nodeHighlightBuf = gl.createBuffer();
      this.nodeIndexBuf = gl.createBuffer();
      this.hasUint32Indices = Boolean(gl.getExtension("OES_element_index_uint"));

      this.edgePosBuf = gl.createBuffer();
      this.edgeColorBuf = gl.createBuffer();
      this.edgeAlphaBuf = gl.createBuffer();

      this.partSrcBuf = gl.createBuffer();
      this.partDstBuf = gl.createBuffer();
      this.partPhaseBuf = gl.createBuffer();
      this.partColorBuf = gl.createBuffer();

      this.twinklePosBuf = gl.createBuffer();
      this.twinkleColorBuf = gl.createBuffer();
      this.twinkleAgeBuf = gl.createBuffer();
      this.twinkleScaleBuf = gl.createBuffer();

      this.cometHeadPosBuf = gl.createBuffer();
      this.cometHeadColorBuf = gl.createBuffer();
      this.cometHeadAlphaBuf = gl.createBuffer();
      this.cometTailPosBuf = gl.createBuffer();
      this.cometTailColorBuf = gl.createBuffer();
      this.cometTailAlphaBuf = gl.createBuffer();
    } catch (err) {
      console.warn("WebGL unavailable, using Canvas2D fallback:", err);
      this.gl = null;
    }
  }

  resize(): void {
    const rect = this.glCanvas.parentElement?.getBoundingClientRect();
    const nextWidth = Math.max(200, Math.floor(rect?.width ?? 640));
    const nextHeight = Math.max(200, Math.floor(rect?.height ?? 420));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    // Keep text/avatar 2D overlay at full crisp DPR while scaling WebGL fill-rate for Retina GPUs
    const nodeCount = this.data?.nodeCount ?? 0;
    const nextGlDpr =
      nodeCount > 100_000
        ? 1
        : nodeCount >= 25_000
          ? Math.min(nextDpr, 1.25)
          : Math.min(nextDpr, 1.5);
    const nextGlW = Math.floor(nextWidth * nextGlDpr);
    const nextGlH = Math.floor(nextHeight * nextGlDpr);
    const nextLabelW = Math.floor(nextWidth * nextDpr);
    const nextLabelH = Math.floor(nextHeight * nextDpr);

    if (
      this.width === nextWidth &&
      this.height === nextHeight &&
      this.dpr === nextDpr &&
      this.glDpr === nextGlDpr &&
      this.glCanvas.width === nextGlW &&
      this.glCanvas.height === nextGlH &&
      this.labelCanvas.width === nextLabelW &&
      this.labelCanvas.height === nextLabelH
    ) {
      return;
    }

    this.width = nextWidth;
    this.height = nextHeight;
    this.dpr = nextDpr;
    this.glDpr = nextGlDpr;

    this.glCanvas.width = nextGlW;
    this.glCanvas.height = nextGlH;
    this.glCanvas.style.width = `${this.width}px`;
    this.glCanvas.style.height = `${this.height}px`;

    this.labelCanvas.width = nextLabelW;
    this.labelCanvas.height = nextLabelH;
    this.labelCanvas.style.width = `${this.width}px`;
    this.labelCanvas.style.height = `${this.height}px`;

    if (this.gl) {
      this.gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);
    }

    // Re-render synchronously right after resizing the canvas backing buffers so
    // the browser never composites an intermediate cleared/blank frame during resize.
    if (this.data && !this.destroyed) {
      this.updateCameraMatrix(0);
      if (this.gl && this.data.nodeCount > 15_000) {
        this.projectOverlaySubset();
      } else {
        this.projectNodes();
      }
      const now = performance.now();
      if (this.gl) {
        this.renderWebGL((now - this.startTime) * 0.001);
        this.renderOverlay(0, now);
      } else {
        this.renderCanvas2DFallback();
      }
      this.webglDirty = false;
      this.labelsDirty = false;
    } else {
      this.webglDirty = true;
      this.labelsDirty = true;
    }
  }

  private nodeColorRgb(idx: number): [number, number, number] {
    if (!this.data) return DISTANCE_PALETTE_RGB[0];
    if (this.colorMode === "clusters" && this.clusterIds.length === this.data.nodeCount) {
      const dist = idx === this.data.rootIndex ? 0 : this.data.distances[idx];
      return shadeColorByDistance(colorForClusterRgb(this.clusterIds[idx]), dist);
    }
    return colorForDistance(this.data.distances[idx]);
  }

  private nodeColorCss(idx: number): string {
    if (!this.data) return DISTANCE_PALETTE_CSS[0];
    if (this.colorMode === "clusters" && this.clusterIds.length === this.data.nodeCount) {
      const dist = idx === this.data.rootIndex ? 0 : this.data.distances[idx];
      return rgbTupleToCss(
        shadeColorByDistance(colorForClusterRgb(this.clusterIds[idx]), dist)
      );
    }
    return DISTANCE_PALETTE_CSS[Math.min(this.data.distances[idx], DISTANCE_PALETTE_CSS.length - 1)];
  }

  private clusterLabelFor(cid: number): string {
    const info = this.clusterInfoById.get(cid);
    if (info) return info.label;
    return `Cluster ${cid + 1}`;
  }

  private drawRootCommunityRing(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    radius: number,
    lineWidth: number
  ): void {
    const ids = this.rootClusterIds;
    const shares = this.rootClusterShares;
    if (ids.length === 0 || shares.length === 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = this.nodeColorCss(this.data?.rootIndex ?? 0);
      ctx.lineWidth = lineWidth;
      ctx.stroke();
      return;
    }
    if (ids.length === 1 || shares[0] >= 0.96) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = colorForClusterCss(ids[0]);
      ctx.lineWidth = lineWidth;
      ctx.stroke();
      return;
    }
    const fullCircle = Math.PI * 2;
    let angle = -Math.PI * 0.5;
    let drawnShare = 0;
    const maxSegments = Math.min(ids.length, 36);
    ctx.lineWidth = lineWidth;
    for (let i = 0; i < maxSegments; i++) {
      const share = shares[i];
      if (share <= 0) continue;
      if (i >= 8 && share < 0.006) break;
      const sweep = share * fullCircle;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, angle, angle + sweep + 0.012);
      ctx.strokeStyle = colorForClusterCss(ids[i]);
      ctx.stroke();
      angle += sweep;
      drawnShare += share;
    }
    const tail = 1 - drawnShare;
    if (tail > 0.005) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, angle, -Math.PI * 0.5 + fullCircle);
      ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
      ctx.stroke();
    }
  }

  setGraph(data: VisualGraphPayload): void {
    this.data = data;
    const N = data.nodeCount;
    const E = data.edgeCount;

    this.avatarCache.clearPending();
    this.avatarAnim.clear();
    this.animatingAvatars = false;
    this.hoveredIndex = -1;
    this.hoveredLabelIndex = -1;
    this.pinnedLabelMeta = null;
    this.hoveredClusterId = -1;
    this.drawnAvatars = [];
    this.drawnLabelBoxes = [];
    this.activeTwinkles = [];
    this.activeComets = [];
    this.activeLivePillIds.clear();
    this.removedGhosts = [];
    this.twinkleCount = 0;
    this.cometHeadCount = 0;
    this.cometTailVertCount = 0;
    this.spotlightNeighborDir.clear();
    this.selectedIndex = -1;
    // Start un-dimmed so all clusters and avatars shine immediately on load!
    this.spotlightIndex = -1;
    this.spotlightPubKey = null;
    this.spotlightNeighbors.clear();
    this.spotlightLinks = [];
    this.spotlightCustomConnections = null;
    this.spotlightFilter = { ...DEFAULT_SPOTLIGHT_FILTER };
    this.spotlightFilterUserCustomized = false;
    this.callbacks.onSelectionChange?.(-1);
    this.callbacks.onSpotlightChange?.(null);

    this.clusterIds = new Uint16Array(N);
    this.clusterSizes = new Uint32Array(0);
    this.clusterCount = 0;
    this.clusterInfos = [];
    this.clusterInfoById.clear();
    this.rootClusterIds = new Uint16Array(0);
    this.rootClusterShares = new Float32Array(0);
    this.clusterRepIndices = [];
    this.primaryClusterRepCount = 0;
    this.haloVertCount = 0;

    this.positions = new Float32Array(N * 3);
    this.hasLayoutPositions = false;
    this.hasClusterAssignment = false;
    this.nodeColors = new Float32Array(N * 4);
    this.nodeSizes = new Float32Array(N);
    this.nodeHighlights = new Float32Array(N);
    if (data.pubKeyToIndex) {
      this.pubKeyToIndex = data.pubKeyToIndex;
    } else {
      const pkMap = new Map<string, number>();
      for (let i = 0; i < N; i++) {
        pkMap.set(data.pubKeys[i].toLowerCase(), i);
      }
      this.pubKeyToIndex = pkMap;
    }
    this.externalHoverIndex = this.externalHoverPubKey
      ? (this.pubKeyToIndex.get(this.externalHoverPubKey) ?? -1)
      : -1;

    this.screenX = new Float32Array(N);
    this.screenY = new Float32Array(N);
    this.screenZ = new Float32Array(N);
    this.screenR = new Float32Array(N);
    this.rawScreenR = new Float32Array(N);

    let maxFollowers = 1;
    for (let i = 0; i < N; i++) {
      if (data.followerCounts[i] > maxFollowers) maxFollowers = data.followerCounts[i];
    }
    let maxNodeSize = 1;
    for (let i = 0; i < N; i++) {
      const isRoot = i === data.rootIndex || data.distances[i] === 0;
      const sz = computeFollowerStarSize(data.followerCounts[i], isRoot, maxFollowers);
      this.nodeSizes[i] = sz;
      if (sz > maxNodeSize) maxNodeSize = sz;
    }
    this.maxNodeSize = maxNodeSize;

    // Linear O(E) importance ordering for huge graphs so adaptive interactive edge LOD
    // always renders mutual, close-hop, and hub links first without extra indirection.
    if (E > 45_000) {
      const bucketCount = 8;
      const counts = new Uint32Array(bucketCount);
      const edgeScores = new Uint8Array(E);
      const edges = data.edges;
      const flags = data.edgeFlags;
      const dists = data.distances;
      for (let e = 0; e < E; e++) {
        const u = edges[e * 2];
        const v = edges[e * 2 + 1];
        const minD = dists[u] < dists[v] ? dists[u] : dists[v];
        const isMutual = (flags[e] & 1) !== 0 ? 1 : 0;
        // Bucket 0 = highest importance (root/1° mutual), bucket 7 = faintest 4° non-mutual
        const bucket =
          minD === 0
            ? 0
            : minD === 1
              ? isMutual
                ? 0
                : 1
              : minD === 2
                ? isMutual
                  ? 2
                  : 3
                : minD === 3
                  ? isMutual
                    ? 4
                    : 5
                  : isMutual
                    ? 6
                    : 7;
        edgeScores[e] = bucket;
        counts[bucket]++;
      }
      const offsets = new Uint32Array(bucketCount);
      let acc = 0;
      for (let b = 0; b < bucketCount; b++) {
        offsets[b] = acc;
        acc += counts[b];
      }
      const sortedEdges = new Uint32Array(E * 2);
      const sortedFlags = new Uint8Array(E);
      for (let e = 0; e < E; e++) {
        const dst = offsets[edgeScores[e]]++;
        sortedEdges[dst * 2] = edges[e * 2];
        sortedEdges[dst * 2 + 1] = edges[e * 2 + 1];
        sortedFlags[dst] = flags[e];
      }
      data.edges.set(sortedEdges);
      data.edgeFlags.set(sortedFlags);
    }

    // Painter's draw order: farthest follow hops first, closest (1° & root) + largest follower hubs last (on top)
    this.nodeDrawOrder = buildPainterDrawOrder(N, data.distances, data.followerCounts);

    // Precompute top hub indices in O(N) without sorting 20k+ hub candidates on the main thread
    const hubCandidates: number[] = [];
    const avatarCandidates: number[] = [];
    for (let i = 0; i < N; i++) {
      if (data.names[i]) hubCandidates.push(i);
      if (data.pictures[i]) avatarCandidates.push(i);
    }
    this.topLabelIndices = selectTopHubs(hubCandidates, data.rootIndex, data.distances, data.followerCounts, 64);
    this.topAvatarIndices = selectTopHubs(avatarCandidates, data.rootIndex, data.distances, data.followerCounts, 140);
    if (N <= 15_000 && avatarCandidates.length > 1) {
      const followers = data.followerCounts;
      avatarCandidates.sort((a, b) => followers[b] - followers[a]);
    }
    this.pictureNodeIndices = Uint32Array.from(avatarCandidates);
    this.liveAddedPictureNodes = [];
    this.liveAddedPictureSet.clear();
    this.viewportProfileChecked = data.profileChecked ?? null;
    this.lastViewportCameraSig = "";
    this.viewportWaveSig = "";
    this.viewportWaveCount = 0;
    this.lastViewportVisibleCount = N;
    this.fullProjectionDirty = true;

    this.edgePos = new Float32Array(E * 6);
    this.edgeColors = new Float32Array(E * 6);
    this.edgeAlphas = new Float32Array(E * 2);

    if (this.gl) {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.nodeSizeBuf);
      this.gl.bufferData(this.gl.ARRAY_BUFFER, this.nodeSizes, this.gl.STATIC_DRAW);
      this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, this.nodeIndexBuf);
      if (N <= 65_535) {
        this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, Uint16Array.from(this.nodeDrawOrder), this.gl.STATIC_DRAW);
        this.nodeIndexType = this.gl.UNSIGNED_SHORT;
      } else if (this.hasUint32Indices) {
        this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, this.nodeDrawOrder, this.gl.STATIC_DRAW);
        this.nodeIndexType = this.gl.UNSIGNED_INT;
      } else {
        this.nodeIndexType = 0;
      }
    }

    // Fit camera cleanly to graph size with breathing margin around all clusters
    const scale = Math.max(1, Math.pow(N / 450, 0.36));
    this.graphCenterX = 0;
    this.graphCenterY = 0;
    this.graphCenterZ = 0;
    this.graphHalfWidth = 0;
    this.graphHalfHeight = 0;
    this.graphRadius = 0;
    this.defaultDistance = 590 * scale;
    this.distance = this.defaultDistance;
    this.goalDistance = this.distance;
    this.targetX = 0;
    this.targetY = 0;
    this.targetZ = 0;
    this.goalTargetX = 0;
    this.goalTargetY = 0;
    this.goalTargetZ = 0;
    this.yaw = 0;
    this.pitch = 0;
    this.goalYaw = 0;
    this.goalPitch = 0;
    this.camX = 0;
    this.camY = 0;
    this.camZ = this.defaultDistance * 1.04;
    this.goalCamX = this.camX;
    this.goalCamY = this.camY;
    this.goalCamZ = this.camZ;
    this.autoRotate = false;

    this.rebuildPaletteColors();
    this.rebuildHighlights();
    this.rebuildParticles();
    this.spatialDirty = true;
    this.gpuBuffersDirty = true;
    this.webglDirty = true;
    this.labelsDirty = true;
    this.resize();
  }

  hasReadyLayout(): boolean {
    if (!this.data || !this.hasLayoutPositions) return false;
    return this.data.nodeCount <= 1 || this.hasClusterAssignment;
  }

  /**
   * Incrementally apply a subgraph update for the same root WITHOUT resetting camera,
   * selection, or existing node positions. Returns a patch plan for `layoutWorker`
   * (`pinnedMask` keeps unchanged nodes motionless while ONLY added/removed elements animate),
   * or `null` if a full fresh `setGraph` should run instead.
   */
  patchGraph(nextData: VisualGraphPayload): IncrementalGraphPatchPlan | null {
    if (!this.data || !this.hasReadyLayout()) return null;
    const plan = planIncrementalGraphPatch(
      this.data,
      this.positions,
      this.clusterIds,
      this.clusterCount,
      nextData,
      this.is3D
    );
    if (!plan) return null;

    const prevData = this.data;
    const prevSelectedPk =
      this.selectedIndex >= 0 ? prevData.pubKeys[this.selectedIndex]?.toLowerCase() : null;
    const prevSpotlightPk =
      this.spotlightIndex >= 0 ? prevData.pubKeys[this.spotlightIndex]?.toLowerCase() : null;
    const prevHoveredPk =
      this.hoveredIndex >= 0 ? prevData.pubKeys[this.hoveredIndex]?.toLowerCase() : null;

    this.data = nextData;
    const N = nextData.nodeCount;
    const E = nextData.edgeCount;

    this.positions = plan.seedPositions.slice();
    this.nodeColors = new Float32Array(N * 4);
    this.nodeSizes = new Float32Array(N);
    this.nodeHighlights = new Float32Array(N);
    if (nextData.pubKeyToIndex) {
      this.pubKeyToIndex = nextData.pubKeyToIndex;
    } else {
      const pkMap = new Map<string, number>();
      for (let i = 0; i < N; i++) {
        pkMap.set(nextData.pubKeys[i].toLowerCase(), i);
      }
      this.pubKeyToIndex = pkMap;
    }

    this.screenX = new Float32Array(N);
    this.screenY = new Float32Array(N);
    this.screenZ = new Float32Array(N);
    this.screenR = new Float32Array(N);
    this.rawScreenR = new Float32Array(N);

    let maxFollowers = 1;
    for (let i = 0; i < N; i++) {
      if (nextData.followerCounts[i] > maxFollowers) maxFollowers = nextData.followerCounts[i];
    }
    let maxNodeSize = 1;
    for (let i = 0; i < N; i++) {
      const isRoot = i === nextData.rootIndex || nextData.distances[i] === 0;
      const sz = computeFollowerStarSize(nextData.followerCounts[i], isRoot, maxFollowers);
      this.nodeSizes[i] = sz;
      if (sz > maxNodeSize) maxNodeSize = sz;
    }
    this.maxNodeSize = maxNodeSize;
    this.spatialDirty = true;
    this.webglDirty = true;

    this.nodeDrawOrder = buildPainterDrawOrder(N, nextData.distances, nextData.followerCounts);

    const hubCandidates: number[] = [];
    const avatarCandidates: number[] = [];
    for (let i = 0; i < N; i++) {
      if (nextData.names[i]) hubCandidates.push(i);
      if (nextData.pictures[i]) avatarCandidates.push(i);
    }
    this.topLabelIndices = selectTopHubs(hubCandidates, nextData.rootIndex, nextData.distances, nextData.followerCounts, 64);
    this.topAvatarIndices = selectTopHubs(avatarCandidates, nextData.rootIndex, nextData.distances, nextData.followerCounts, 140);
    if (N <= 15_000 && avatarCandidates.length > 1) {
      const followers = nextData.followerCounts;
      avatarCandidates.sort((a, b) => followers[b] - followers[a]);
    }
    this.pictureNodeIndices = Uint32Array.from(avatarCandidates);
    this.liveAddedPictureNodes = [];
    this.liveAddedPictureSet.clear();
    this.viewportProfileChecked = nextData.profileChecked ?? null;
    this.lastViewportCameraSig = "";
    this.viewportWaveSig = "";
    this.viewportWaveCount = 0;
    this.fullProjectionDirty = true;

    this.edgePos = new Float32Array(E * 6);
    this.edgeColors = new Float32Array(E * 6);
    this.edgeAlphas = new Float32Array(E * 2);

    if (this.gl) {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.nodeSizeBuf);
      this.gl.bufferData(this.gl.ARRAY_BUFFER, this.nodeSizes, this.gl.STATIC_DRAW);
      this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, this.nodeIndexBuf);
      if (N <= 65_535) {
        this.gl.bufferData(
          this.gl.ELEMENT_ARRAY_BUFFER,
          Uint16Array.from(this.nodeDrawOrder),
          this.gl.STATIC_DRAW
        );
        this.nodeIndexType = this.gl.UNSIGNED_SHORT;
      } else if (this.hasUint32Indices) {
        this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, this.nodeDrawOrder, this.gl.STATIC_DRAW);
        this.nodeIndexType = this.gl.UNSIGNED_INT;
      } else {
        this.nodeIndexType = 0;
      }
    }

    // Remap active live twinkles & comets cleanly by pubkey
    const remappedTwinkles = [];
    for (const tw of this.activeTwinkles) {
      const pk = prevData.pubKeys[tw.nodeIdx]?.toLowerCase();
      const ni = pk ? this.pubKeyToIndex.get(pk) : undefined;
      if (ni !== undefined) remappedTwinkles.push({ ...tw, nodeIdx: ni });
    }
    this.activeTwinkles = remappedTwinkles;

    const remappedComets = [];
    for (const c of this.activeComets) {
      const spk = prevData.pubKeys[c.srcIdx]?.toLowerCase();
      const dpk = prevData.pubKeys[c.dstIdx]?.toLowerCase();
      const ns = spk ? this.pubKeyToIndex.get(spk) : undefined;
      const nd = dpk ? this.pubKeyToIndex.get(dpk) : undefined;
      if (ns !== undefined && nd !== undefined && ns !== nd) {
        remappedComets.push({ ...c, srcIdx: ns, dstIdx: nd });
      }
    }
    this.activeComets = remappedComets;

    // Preserve active avatar animations across live graph patches so visible avatars
    // never vanish or restart their fade-in when node indices shift.
    if (this.avatarAnim.size > 0) {
      const remappedAvatars = new Map<number, { r: number; alpha: number; img: CachedAvatarSprite }>();
      for (const [oldIdx, state] of this.avatarAnim) {
        const pk = prevData.pubKeys[oldIdx]?.toLowerCase();
        const ni = pk ? this.pubKeyToIndex.get(pk) : undefined;
        if (ni !== undefined) {
          remappedAvatars.set(ni, state);
        }
      }
      this.avatarAnim = remappedAvatars;
    }

    // Remap selection, spotlight, and hover without losing user context
    this.selectedIndex = prevSelectedPk ? (this.pubKeyToIndex.get(prevSelectedPk) ?? -1) : -1;
    this.hoveredIndex = prevHoveredPk ? (this.pubKeyToIndex.get(prevHoveredPk) ?? -1) : -1;
    this.externalHoverIndex = this.externalHoverPubKey
      ? (this.pubKeyToIndex.get(this.externalHoverPubKey) ?? -1)
      : -1;
    this.hoveredLabelIndex = -1;
    this.pinnedLabelMeta = null;

    this.setClusters(plan.clusterIds.slice(), plan.clusterCount, plan.clusterSizes.slice());
    if (prevSpotlightPk) {
      const nextSpot = this.pubKeyToIndex.get(prevSpotlightPk) ?? -1;
      this.setSpotlight(nextSpot, false);
    } else {
      this.spotlightIndex = -1;
      this.rebuildHighlights();
    }
    this.callbacks.onSelectionChange?.(this.selectedIndex);

    // Animate ONLY what was added or removed!
    const now = performance.now();
    if (plan.addedIndices.length > 0 && plan.addedIndices.length <= 24) {
      for (const idx of plan.addedIndices) {
        this.triggerTwinkle(idx, [0.22, 0.95, 0.65], 1.15, "+");
      }
    }
    if (plan.addedEdges.length > 0 && plan.addedEdges.length <= 16) {
      for (const [u, v] of plan.addedEdges) {
        this.triggerMention(u, v, [0.22, 0.95, 0.65], "+", { kind: "follow" });
      }
    }
    if (plan.removedEdges.length > 0 && plan.removedEdges.length <= 16) {
      for (const [u, v] of plan.removedEdges) {
        this.triggerMention(u, v, [1.0, 0.44, 0.64], "−", { kind: "unfollow" });
      }
    }
    if (plan.removedPositions.length > 0 && plan.removedPositions.length <= 32) {
      for (const pt of plan.removedPositions) {
        this.removedGhosts.push({
          x: pt.x,
          y: pt.y,
          z: pt.z,
          startMs: now,
          durationMs: 1100,
        });
      }
    }

    const scale = Math.max(1, Math.pow(Math.max(1, N) / 450, 0.36));
    this.defaultDistance = 590 * scale;
    this.recomputeGraphBounds();
    this.syncEdgeGeometry();
    this.gpuBuffersDirty = true;
    this.labelsDirty = true;
    this.resize();
    return plan;
  }

  setClusters(
    clusterIds: Uint16Array,
    clusterCount: number,
    clusterSizes: Uint32Array,
    rootClusterIds?: Uint16Array,
    rootClusterShares?: Float32Array
  ): void {
    if (!this.data || clusterIds.length !== this.data.nodeCount) return;
    this.clusterIds = clusterIds;
    this.clusterCount = clusterCount;
    this.clusterSizes = clusterSizes;
    this.hasClusterAssignment = clusterCount > 0;

    const data = this.data;
    const N = data.nodeCount;
    if (rootClusterIds && rootClusterShares && rootClusterIds.length === rootClusterShares.length) {
      this.rootClusterIds = rootClusterIds;
      this.rootClusterShares = rootClusterShares;
    } else {
      const breakdown = computeRootClusterShares(
        data.edges,
        data.edgeFlags,
        data.rootIndex,
        clusterIds,
        N
      );
      this.rootClusterIds = breakdown.rootClusterIds;
      this.rootClusterShares = breakdown.rootClusterShares;
    }

    // Build readable cluster summaries for all real communities (size >= 4) in a single O(N) pass
    const topCount = Math.min(clusterCount, MAX_INFO_CLUSTERS);
    const topNamedByCluster: number[][] = Array.from({ length: topCount }, () => []);
    const topAnyByCluster: number[][] = Array.from({ length: topCount }, () => []);
    const memberCounts = new Uint32Array(topCount);
    const followers = data.followerCounts;
    const insertTop3 = (arr: number[], idx: number) => {
      const f = followers[idx];
      if (arr.length === 3 && f <= followers[arr[2]]) return;
      let pos = arr.length < 3 ? arr.length : 2;
      while (pos > 0 && f > followers[arr[pos - 1]]) pos--;
      if (arr.length < 3) arr.push(idx);
      for (let j = arr.length - 1; j > pos; j--) arr[j] = arr[j - 1];
      arr[pos] = idx;
    };
    for (let i = 0; i < N; i++) {
      if (i === data.rootIndex) continue;
      const c = clusterIds[i];
      if (c >= topCount) continue;
      memberCounts[c]++;
      insertTop3(topAnyByCluster[c], i);
      if (hasRealDisplayName(data.names[i], data.nip05s[i])) {
        insertTop3(topNamedByCluster[c], i);
      }
    }

    const infos: ClusterDisplayInfo[] = [];
    this.clusterInfoById.clear();
    for (let c = 0; c < topCount; c++) {
      const size = clusterSizes[c] ?? memberCounts[c];
      if (size < 4) continue;
      const topNamed = topNamedByCluster[c];
      const topAny = topAnyByCluster[c];

      const hubNames: string[] = [];
      const repIndices: number[] = [];
      let isPlaceholder = false;
      for (let k = 0; k < topNamed.length && repIndices.length < 3; k++) {
        const m = topNamed[k];
        repIndices.push(m);
        const raw = data.names[m]?.trim();
        if (raw && hubNames.length < 2) {
          hubNames.push(truncateCodePoints(raw, 16));
        }
      }
      for (let k = 0; k < topAny.length && repIndices.length < 3; k++) {
        const m = topAny[k];
        if (!repIndices.includes(m)) repIndices.push(m);
      }
      if (hubNames.length === 0 && topAny.length > 0) {
        const m0 = topAny[0];
        isPlaceholder = !hasRealDisplayName("", data.nip05s[m0]);
        hubNames.push(
          truncateCodePoints(formatDisplayName("", data.pubKeys[m0], data.nip05s[m0]), 16)
        );
      }
      const label = hubNames.length > 0 ? hubNames.join(" · ") : `Cluster ${c + 1}`;
      const info: ClusterDisplayInfo = {
        id: c,
        size,
        label,
        isPlaceholder,
        representativeIndices: repIndices,
        colorRgb: colorForClusterRgb(c),
        colorCss: colorForClusterCss(c),
        cx: 0,
        cy: 0,
        cz: 0,
        radius: 60,
      };
      infos.push(info);
      this.clusterInfoById.set(c, info);
    }
    this.clusterInfos = infos;

    // Interleave each cluster's top representative users round-robin so every community
    // gets anchored directly by real user labels instead of floating cluster name banners.
    const reps: number[] = [];
    const seenRep = new Set<number>();
    let primaryCount = 0;
    for (let rank = 0; rank < 3; rank++) {
      for (let i = 0; i < infos.length; i++) {
        const idx = infos[i].representativeIndices[rank];
        if (idx !== undefined && !seenRep.has(idx)) {
          seenRep.add(idx);
          reps.push(idx);
          if (rank === 0) primaryCount++;
        }
      }
    }
    this.clusterRepIndices = reps;
    this.primaryClusterRepCount = primaryCount;
    this.callbacks.onClustersChange?.(
      infos.map((c) => ({ id: c.id, size: c.size, label: c.label, colorCss: c.colorCss }))
    );

    this.rebuildPaletteColors();
    this.rebuildHighlights();
    this.rebuildParticles();
    this.rebuildHaloGeometry();
    this.labelsDirty = true;
  }

  private rebuildPaletteColors(): void {
    if (!this.data) return;
    const data = this.data;
    const N = data.nodeCount;
    const E = data.edgeCount;
    const useClusters = this.colorMode === "clusters" && this.clusterIds.length === N && this.clusterCount > 1;

    for (let i = 0; i < N; i++) {
      const [r, g, b] = this.nodeColorRgb(i);
      const a = distanceBrilliance(data.distances[i], useClusters ? "clusters" : "distance");
      const o = i * 4;
      this.nodeColors[o] = r;
      this.nodeColors[o + 1] = g;
      this.nodeColors[o + 2] = b;
      this.nodeColors[o + 3] = a;
    }

    const baseEdgeAlpha =
      E > 500_000
        ? 0.008
        : E > 220_000
          ? 0.012
          : E > 90_000
            ? 0.020
            : E > 45_000
              ? 0.032
              : E > 20_000
                ? 0.048
                : E > 8_000
                  ? 0.08
                  : E > 3_000
                    ? 0.135
                    : 0.22;

    for (let e = 0; e < E; e++) {
      const u = data.edges[e * 2];
      const v = data.edges[e * 2 + 1];
      const isMutual = (data.edgeFlags[e] & 1) !== 0;
      let rgb: [number, number, number];
      let a = baseEdgeAlpha;
      if (useClusters) {
        const cu = this.clusterIds[u];
        const cv = this.clusterIds[v];
        if (cu === cv) {
          rgb = colorForClusterRgb(cu);
          // Crisp intra-cluster links make community structure (including root's own community) obvious
          a = Math.min(0.42, baseEdgeAlpha * (isMutual ? 2.2 : 1.55));
        } else {
          rgb = BRIDGE_EDGE_RGB;
          // Gossamer cross-cluster bridges keep space between clusters open and clean
          a = baseEdgeAlpha * 0.42;
        }
      } else {
        rgb = colorForDistance(data.edgeDistances[e]);
        if (isMutual) {
          a = Math.min(0.36, baseEdgeAlpha * 1.6);
        }
      }
      const o = e * 6;
      this.edgeColors[o] = rgb[0];
      this.edgeColors[o + 1] = rgb[1];
      this.edgeColors[o + 2] = rgb[2];
      this.edgeColors[o + 3] = rgb[0];
      this.edgeColors[o + 4] = rgb[1];
      this.edgeColors[o + 5] = rgb[2];
      this.edgeAlphas[e * 2] = a;
      this.edgeAlphas[e * 2 + 1] = a;
    }

    this.staticColorsDirty = true;
  }

  /**
   * Update a single user's cached display name / nip05 / avatar in place as live kind 0
   * metadata arrives from Nostr without resetting the force layout or camera.
   */
  updateProfile(profile: {
    pubKey: string;
    name?: string;
    nip05?: string;
    picture?: string;
  }): boolean {
    if (!this.data) return false;
    const idx = this.pubKeyToIndex.get(profile.pubKey.toLowerCase());
    if (idx === undefined) return false;

    const data = this.data;
    const nextName = profile.name?.trim() ?? "";
    const nextNip05 = profile.nip05?.trim() ?? "";
    const nextPic = profile.picture?.trim() || undefined;
    let changed = false;

    if (nextName && data.names[idx] !== nextName) {
      data.names[idx] = nextName;
      changed = true;
    }
    if (nextNip05 && data.nip05s[idx] !== nextNip05) {
      data.nip05s[idx] = nextNip05;
      changed = true;
    }
    if (nextPic && data.pictures[idx] !== nextPic) {
      const hadPic = Boolean(data.pictures[idx]);
      data.pictures[idx] = nextPic;
      changed = true;
      if (!hadPic) {
        if (!this.liveAddedPictureSet.has(idx)) {
          this.liveAddedPictureSet.add(idx);
          this.liveAddedPictureNodes.push(idx);
          if (this.liveAddedPictureNodes.length >= 128) {
            if (data.nodeCount <= 15_000) {
              const allPics: number[] = [];
              for (let i = 0; i < data.nodeCount; i++) {
                if (data.pictures[i]) allPics.push(i);
              }
              const followers = data.followerCounts;
              allPics.sort((a, b) => followers[b] - followers[a]);
              this.pictureNodeIndices = Uint32Array.from(allPics);
            } else {
              this.spatialDirty = true;
            }
            this.liveAddedPictureNodes = [];
            this.liveAddedPictureSet.clear();
          }
        }
        if (this.topAvatarIndices.length < 140 && !this.topAvatarIndices.includes(idx)) {
          this.topAvatarIndices.push(idx);
        }
      }
    }

    if (!changed) return false;

    // Refresh topLabelIndices if this newly named node ranks among the top ambient hubs
    if (data.names[idx] && !this.topLabelIndices.includes(idx)) {
      const scoreOf = (i: number) =>
        i === data.rootIndex ? Infinity : data.followerCounts[i] + (data.distances[i] === 1 ? 5000 : 0);
      const myScore = scoreOf(idx);
      const last = this.topLabelIndices[this.topLabelIndices.length - 1];
      if (this.topLabelIndices.length < 64 || (last !== undefined && myScore > scoreOf(last))) {
        this.topLabelIndices.push(idx);
        this.topLabelIndices.sort((a, b) => scoreOf(b) - scoreOf(a));
        if (this.topLabelIndices.length > 64) this.topLabelIndices.length = 64;
      }
    }

    // Refresh cluster macro badge label only if the cluster still has a placeholder or this node is a representative
    if (this.clusterIds.length === data.nodeCount && this.clusterInfos.length > 0) {
      const cid = this.clusterIds[idx];
      const info = this.clusterInfoById.get(cid);
      if (info && (info.isPlaceholder || info.representativeIndices.includes(idx))) {
        let named0 = -1;
        let named1 = -1;
        let top0 = -1;
        const followers = data.followerCounts;
        for (let i = 0; i < data.nodeCount; i++) {
          if (i === data.rootIndex || this.clusterIds[i] !== cid) continue;
          const f = followers[i];
          if (top0 === -1 || f > followers[top0]) top0 = i;
          if (data.names[i]?.trim()) {
            if (named0 === -1 || f > followers[named0]) {
              named1 = named0;
              named0 = i;
            } else if (named1 === -1 || f > followers[named1]) {
              named1 = i;
            }
          }
        }
        const hubNames: string[] = [];
        let isPlaceholder = false;
        if (named0 !== -1) hubNames.push(truncateCodePoints(data.names[named0].trim(), 16));
        if (named1 !== -1) hubNames.push(truncateCodePoints(data.names[named1].trim(), 16));
        if (hubNames.length === 0 && top0 !== -1) {
          isPlaceholder = !hasRealDisplayName("", data.nip05s[top0]);
          hubNames.push(
            truncateCodePoints(formatDisplayName("", data.pubKeys[top0], data.nip05s[top0]), 16)
          );
        }
        if (hubNames.length > 0) {
          info.label = hubNames.join(" · ");
          info.isPlaceholder = isPlaceholder;
        }
      }
    }

    // Refresh active spotlight pill if this user is currently spotlighted
    if (idx === this.spotlightIndex) {
      this.emitSpotlightSummary(idx);
    }

    this.labelsDirty = true;
    return true;
  }

  private recomputeGraphBounds(): void {
    const N = this.data?.nodeCount ?? 0;
    if (N === 0 || this.positions.length < N * 3) {
      this.graphCenterX = 0;
      this.graphCenterY = 0;
      this.graphCenterZ = 0;
      this.graphHalfWidth = 0;
      this.graphHalfHeight = 0;
      this.graphRadius = 0;
      return;
    }
    const pos = this.positions;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let maxR2 = 0;
    for (let i = 0; i < N; i++) {
      const x = pos[i * 3];
      const y = pos[i * 3 + 1];
      const z = this.is3D ? pos[i * 3 + 2] : 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      const r2 = x * x + y * y + z * z;
      if (r2 > maxR2) maxR2 = r2;
    }
    this.graphCenterX = (minX + maxX) * 0.5;
    this.graphCenterY = (minY + maxY) * 0.5;
    this.graphCenterZ = this.is3D ? (minZ + maxZ) * 0.5 : 0;
    this.graphHalfWidth = (maxX - minX) * 0.5;
    this.graphHalfHeight = (maxY - minY) * 0.5;
    this.graphRadius = Math.sqrt(maxR2);
  }

  private getCameraBounds(): CameraZoomBounds {
    return computeCameraZoomBounds({
      nodeCount: this.data?.nodeCount ?? 500,
      graphHalfWidth: this.graphHalfWidth,
      graphHalfHeight: this.graphHalfHeight,
      graphRadius: this.graphRadius,
      aspect: this.width / Math.max(1, this.height),
    });
  }

  updatePositions(positions: Float32Array): void {
    if (!this.data || positions.length !== this.data.nodeCount * 3) return;
    this.positions = positions;
    this.hasLayoutPositions = hasValidLayoutPositions(
      positions,
      this.data.nodeCount,
      this.data.rootIndex,
      this.is3D
    );
    this.recomputeGraphBounds();
    this.syncEdgeGeometry();
    this.rebuildHaloGeometry();
    this.spatialDirty = true;
    this.gpuBuffersDirty = true;
    this.webglDirty = true;
    this.labelsDirty = true;
    const now = performance.now();
    if (now - this.lastLayoutRescanMs > 900) {
      this.lastLayoutRescanMs = now;
      this.lastViewportCameraSig = "";
    }
  }

  private syncOrbitCamPosition(): void {
    const { fx, fy, fz } = this.getCameraBasis();
    this.camX = this.targetX - fx * this.distance;
    this.camY = this.targetY - fy * this.distance;
    this.camZ = this.targetZ - fz * this.distance;
  }

  setMode(is3D: boolean): void {
    if (this.is3D === is3D) return;
    this.is3D = is3D;
    this.autoRotate = false;
    this.animatingCamera = false;
    this.panVelX = 0;
    this.panVelY = 0;
    this.panVelZ = 0;
    const { max2DDistance, max3DRadius } = this.getCameraBounds();
    if (!is3D) {
      this.exitPointerLock();
      this.virtualMoveForward = 0;
      this.virtualMoveRight = 0;
      this.virtualMoveUp = 0;
      this.voidArrowAlpha = 0;
      this.voidArrowHasAngle = false;
      this.voidArrowAnimating = false;
      this.voidArrowHovered = false;
      this.voidArrowPos = null;
      if (this.flyMode3D) {
        const { fx, fy, fz } = this.getCameraBasis();
        const tPlane = Math.abs(fz) > 0.15 ? -this.camZ / fz : 0;
        if (tPlane > 20 && tPlane < max2DDistance) {
          this.targetX = this.camX + fx * tPlane;
          this.targetY = this.camY + fy * tPlane;
          this.distance = Math.max(40, Math.min(max2DDistance, tPlane));
        } else {
          this.targetX = this.camX;
          this.targetY = this.camY;
          this.distance = Math.max(
            80,
            Math.min(max2DDistance, Math.hypot(this.camX, this.camY, this.camZ) || this.defaultDistance)
          );
        }
      }
      this.targetZ = 0;
      this.distance = Math.max(25, Math.min(max2DDistance, this.distance));
      this.goalTargetX = this.targetX;
      this.goalTargetY = this.targetY;
      this.goalTargetZ = 0;
      this.goalDistance = this.distance;
    } else {
      // Seamlessly enter 3D (orbit or fly) centered on the current 2D viewport
      this.yaw = 0;
      this.pitch = 0;
      this.targetZ = this.graphCenterZ;
      this.distance = Math.max(40, Math.min(max3DRadius, this.distance * 1.04));
      this.goalTargetX = this.targetX;
      this.goalTargetY = this.targetY;
      this.goalTargetZ = this.targetZ;
      this.goalDistance = this.distance;
      this.goalYaw = 0;
      this.goalPitch = 0;
      this.syncOrbitCamPosition();
      this.goalCamX = this.camX;
      this.goalCamY = this.camY;
      this.goalCamZ = this.camZ;
    }
    this.rebuildHaloGeometry();
    this.spatialDirty = true;
    this.webglDirty = true;
    this.labelsDirty = true;
  }

  set3DFlyMode(enabled: boolean): void {
    if (this.flyMode3D === enabled) return;
    this.flyMode3D = enabled;
    this.animatingCamera = false;
    this.panVelX = 0;
    this.panVelY = 0;
    this.panVelZ = 0;
    this.virtualMoveForward = 0;
    this.virtualMoveRight = 0;
    this.virtualMoveUp = 0;
    if (!enabled) {
      this.exitPointerLock();
      if (this.is3D) {
        // Project orbit target along current look ray so switching Fly -> Orbit never jumps
        const { max3DRadius } = this.getCameraBounds();
        const { fx, fy, fz } = this.getCameraBasis();
        const distFromCenter = Math.hypot(
          this.camX - this.graphCenterX,
          this.camY - this.graphCenterY,
          this.camZ - this.graphCenterZ
        );
        const orbitDist = Math.max(
          80,
          Math.min(max3DRadius * 0.75, distFromCenter || this.defaultDistance)
        );
        this.distance = orbitDist;
        this.targetX = this.camX + fx * orbitDist;
        this.targetY = this.camY + fy * orbitDist;
        this.targetZ = this.camZ + fz * orbitDist;
        this.goalTargetX = this.targetX;
        this.goalTargetY = this.targetY;
        this.goalTargetZ = this.targetZ;
        this.goalDistance = this.distance;
        this.goalYaw = this.yaw;
        this.goalPitch = this.pitch;
      }
    } else if (this.is3D) {
      this.syncOrbitCamPosition();
      this.goalCamX = this.camX;
      this.goalCamY = this.camY;
      this.goalCamZ = this.camZ;
      this.goalYaw = this.yaw;
      this.goalPitch = this.pitch;
    }
    this.labelsDirty = true;
  }

  requestPointerLock(): void {
    if (!this.is3D || !this.flyMode3D || this.pointerLocked) return;
    try {
      const maybePromise = this.labelCanvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {
          // Ignore browser rejection (e.g. Esc cooldown or unsupported environment)
        });
      }
    } catch {
      // ignore
    }
  }

  exitPointerLock(): void {
    try {
      if (typeof document !== "undefined" && document.pointerLockElement === this.labelCanvas) {
        document.exitPointerLock?.();
      }
    } catch {
      // ignore
    }
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  wasPointerLockJustExited(withinMs = 250): boolean {
    return performance.now() - this.lastPointerLockExitMs < withinMs;
  }

  /**
   * Continuous analog virtual flight input (each axis clamped to [-1, 1])
   * used by mobile/touchscreen controls when optional 3D Fly Mode is enabled.
   */
  setVirtualMoveInput(forward: number, right: number, up: number): void {
    this.virtualMoveForward = Math.max(-1, Math.min(1, Number.isFinite(forward) ? forward : 0));
    this.virtualMoveRight = Math.max(-1, Math.min(1, Number.isFinite(right) ? right : 0));
    this.virtualMoveUp = Math.max(-1, Math.min(1, Number.isFinite(up) ? up : 0));
    if (
      this.virtualMoveForward !== 0 ||
      this.virtualMoveRight !== 0 ||
      this.virtualMoveUp !== 0
    ) {
      this.autoRotate = false;
      this.animatingCamera = false;
    }
  }

  private getCameraBasis(): {
    fx: number;
    fy: number;
    fz: number;
    rx: number;
    ry: number;
    rz: number;
    ux: number;
    uy: number;
    uz: number;
  } {
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    return {
      fx: -sy * cp,
      fy: -sp,
      fz: -cy * cp,
      rx: cy,
      ry: 0,
      rz: -sy,
      ux: -sy * sp,
      uy: cp,
      uz: -cy * sp,
    };
  }

  private flyToTarget(tx: number, ty: number, tz: number, standoff: number): void {
    if (this.is3D && this.flyMode3D) {
      let dx = this.camX - tx;
      let dy = this.camY - ty;
      let dz = this.camZ - tz;
      const len = Math.hypot(dx, dy, dz);
      if (len < 1e-3) {
        dx = 0;
        dy = 0;
        dz = 1;
      } else {
        dx /= len;
        dy /= len;
        dz /= len;
      }
      this.goalCamX = tx + dx * Math.max(40, standoff);
      this.goalCamY = ty + dy * Math.max(40, standoff);
      this.goalCamZ = tz + dz * Math.max(40, standoff);
      const fx = -dx;
      const fy = -dy;
      const fz = -dz;
      this.goalPitch = Math.max(-1.42, Math.min(1.42, Math.asin(Math.max(-1, Math.min(1, -fy)))));
      this.goalYaw = Math.atan2(-fx, -fz);
      this.animatingCamera = true;
      this.autoRotate = false;
      return;
    }
    this.goalTargetX = tx;
    this.goalTargetY = ty;
    this.goalTargetZ = tz;
    this.goalDistance = Math.max(40, standoff);
    this.goalYaw = this.yaw;
    this.goalPitch = this.pitch;
    this.animatingCamera = true;
    this.autoRotate = false;
  }

  private turnTowardPoint(tx: number, ty: number, tz: number): void {
    if (this.is3D && this.flyMode3D) {
      const dx = tx - this.camX;
      const dy = ty - this.camY;
      const dz = tz - this.camZ;
      const len = Math.hypot(dx, dy, dz);
      if (len < 1e-3) return;
      const fx = dx / len;
      const fy = dy / len;
      const fz = dz / len;
      this.goalCamX = this.camX;
      this.goalCamY = this.camY;
      this.goalCamZ = this.camZ;
      this.goalPitch = Math.max(-1.42, Math.min(1.42, Math.asin(Math.max(-1, Math.min(1, -fy)))));
      this.goalYaw = Math.atan2(-fx, -fz);
      this.animatingCamera = true;
      this.autoRotate = false;
      return;
    }
    const { overviewDistance } = this.getCameraBounds();
    this.goalTargetX = tx;
    this.goalTargetY = ty;
    this.goalTargetZ = tz;
    this.goalDistance = Math.min(this.distance, overviewDistance);
    this.goalYaw = this.yaw;
    this.goalPitch = this.pitch;
    this.animatingCamera = true;
    this.autoRotate = false;
  }

  private pickVoidArrow(x: number, y: number): boolean {
    const pos = this.voidArrowPos;
    if (!pos || this.voidArrowAlpha < 0.12) return false;
    return Math.hypot(x - pos.x, y - pos.y) <= pos.r;
  }

  setColorMode(mode: GraphColorMode): void {
    if (this.colorMode === mode) return;
    this.colorMode = mode;
    this.rebuildPaletteColors();
    this.rebuildHighlights();
    this.rebuildParticles();
    this.rebuildHaloGeometry();
    this.webglDirty = true;
    this.labelsDirty = true;
  }

  setShowParticles(show: boolean): void {
    this.showParticles = show;
  }

  triggerTwinkle(
    nodeIdx: number,
    rgb: [number, number, number],
    scale = 1.0,
    glyph = "",
    isMention = false,
    eventContext?: LiveLabelEventRef
  ): void {
    if (!this.data || nodeIdx < 0 || nodeIdx >= this.data.nodeCount) return;
    const now = performance.now();
    const calloutUntilMs = now + 4800;
    for (let i = 0; i < this.activeTwinkles.length; i++) {
      const tw = this.activeTwinkles[i];
      if (tw.nodeIdx === nodeIdx) {
        tw.startMs = now;
        tw.calloutUntilMs = Math.max(tw.calloutUntilMs, calloutUntilMs);
        tw.r = rgb[0];
        tw.g = rgb[1];
        tw.b = rgb[2];
        tw.scale = Math.max(tw.scale, scale);
        tw.glyph = glyph || tw.glyph;
        tw.isMention = tw.isMention || isMention;
        if (eventContext) tw.eventContext = eventContext;
        return;
      }
    }
    if (this.activeTwinkles.length >= MAX_LIVE_TWINKLES) {
      // Never evict a twinkle whose label or avatar is currently hovered
      let evictIdx = -1;
      for (let i = 0; i < this.activeTwinkles.length; i++) {
        const nid = this.activeTwinkles[i].nodeIdx;
        if (nid !== this.hoveredIndex && nid !== this.hoveredLabelIndex) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx >= 0) {
        this.activeTwinkles.splice(evictIdx, 1);
      } else {
        return;
      }
    }
    this.activeTwinkles.push({
      nodeIdx,
      startMs: now,
      durationMs: 2400,
      calloutUntilMs,
      r: rgb[0],
      g: rgb[1],
      b: rgb[2],
      scale,
      glyph,
      isMention,
      eventContext,
    });
  }

  triggerMention(
    srcIdx: number,
    dstIdx: number,
    rgb: [number, number, number],
    glyph = "",
    icon?: LiveSparkleIcon,
    eventContext?: LiveLabelEventRef
  ): void {
    if (
      !this.data ||
      srcIdx < 0 ||
      dstIdx < 0 ||
      srcIdx >= this.data.nodeCount ||
      dstIdx >= this.data.nodeCount ||
      srcIdx === dstIdx
    ) {
      return;
    }
    const now = performance.now();
    if (this.activeComets.length >= MAX_LIVE_COMETS) {
      this.activeComets.shift();
    }
    const bowSign = ((srcIdx * 31 + dstIdx * 17) & 1) === 0 ? 1 : -1;
    this.activeComets.push({
      srcIdx,
      dstIdx,
      startMs: now,
      durationMs: 2100,
      r: rgb[0],
      g: rgb[1],
      b: rgb[2],
      bowSign,
      glyph,
      icon,
    });
    this.triggerTwinkle(srcIdx, rgb, 0.9, glyph, true, eventContext);
    // Also surface the destination actor's avatar & label right away while the comet arcs toward them
    this.triggerTwinkle(dstIdx, rgb, 0.55, glyph, true, eventContext);
  }

  clearLiveEffects(): void {
    this.activeTwinkles = [];
    this.activeComets = [];
    this.activeLivePillIds.clear();
    this.removedGhosts = [];
    if (this.pinnedLabelMeta?.liveOverlay) {
      this.hoveredLabelIndex = -1;
      this.pinnedLabelMeta = null;
    }
    this.twinkleCount = 0;
    this.cometHeadCount = 0;
    this.cometTailVertCount = 0;
    this.webglDirty = true;
    this.labelsDirty = true;
  }

  private updateLiveEffects(nowMs: number): void {
    if (!this.data || this.positions.length !== this.data.nodeCount * 3) {
      this.twinkleCount = 0;
      this.cometHeadCount = 0;
      this.cometTailVertCount = 0;
      return;
    }

    const pos = this.positions;

    let hCount = 0;
    let tVerts = 0;
    for (let i = this.activeComets.length - 1; i >= 0; i--) {
      const c = this.activeComets[i];
      const rawT = (nowMs - c.startMs) / c.durationMs;
      if (rawT >= 1.0) {
        this.triggerTwinkle(c.dstIdx, [c.r, c.g, c.b], 1.15, c.glyph, true);
        this.activeComets.splice(i, 1);
        continue;
      }
      if (rawT < 0) continue;

      const u0 = c.srcIdx * 3;
      const v0 = c.dstIdx * 3;
      const sx = pos[u0];
      const sy = pos[u0 + 1];
      const sz = this.is3D ? pos[u0 + 2] : 0;
      const ex = pos[v0];
      const ey = pos[v0 + 1];
      const ez = this.is3D ? pos[v0 + 2] : 0;

      const dx = ex - sx;
      const dy = ey - sy;
      const dz = ez - sz;
      const dist = Math.hypot(dx, dy, dz) || 1;
      const bow = Math.min(185, Math.max(28, dist * 0.25)) * c.bowSign;

      let px = -dy / dist;
      let py = dx / dist;
      let pz = 0;
      if (this.is3D) {
        const horiz = Math.hypot(dx, dz) || 1;
        px = (-dz / horiz) * 0.45;
        py = 0.78;
        pz = (dx / horiz) * 0.45;
      }
      const cx = (sx + ex) * 0.5 + px * bow;
      const cy = (sy + ey) * 0.5 + py * bow;
      const cz = this.is3D ? (sz + ez) * 0.5 + pz * bow : 0;

      const tHead = 1 - Math.pow(1 - rawT, 1.75);
      const tTailStart = Math.max(0, tHead - 0.36);

      const evalBezier = (u: number): [number, number, number] => {
        const inv = 1 - u;
        return [
          inv * inv * sx + 2 * inv * u * cx + u * u * ex,
          inv * inv * sy + 2 * inv * u * cy + u * u * ey,
          inv * inv * sz + 2 * inv * u * cz + u * u * ez,
        ];
      };

      const [hx, hy, hz] = evalBezier(tHead);
      const headAlpha = rawT < 0.08 ? rawT / 0.08 : rawT > 0.88 ? (1 - rawT) / 0.12 : 1.0;

      this.cometHeadPos[hCount * 3] = hx;
      this.cometHeadPos[hCount * 3 + 1] = hy;
      this.cometHeadPos[hCount * 3 + 2] = hz;
      this.cometHeadColors[hCount * 3] = c.r;
      this.cometHeadColors[hCount * 3 + 1] = c.g;
      this.cometHeadColors[hCount * 3 + 2] = c.b;
      this.cometHeadAlphas[hCount] = headAlpha;
      this.cometHeadIcons[hCount] = c.icon;
      hCount++;

      const span = tHead - tTailStart;
      if (span > 0.005) {
        let prev = evalBezier(tTailStart);
        for (let seg = 1; seg <= COMET_TAIL_SEGMENTS; seg++) {
          const f0 = (seg - 1) / COMET_TAIL_SEGMENTS;
          const f1 = seg / COMET_TAIL_SEGMENTS;
          const next = evalBezier(tTailStart + span * f1);

          const a0 = f0 * f0 * 0.92 * headAlpha;
          const a1 = f1 * f1 * 0.96 * headAlpha;
          const w0 = f0 * 0.45;
          const w1 = f1 * 0.65;

          const o0 = tVerts * 3;
          this.cometTailPos[o0] = prev[0];
          this.cometTailPos[o0 + 1] = prev[1];
          this.cometTailPos[o0 + 2] = prev[2];
          this.cometTailColors[o0] = c.r + (1 - c.r) * w0;
          this.cometTailColors[o0 + 1] = c.g + (1 - c.g) * w0;
          this.cometTailColors[o0 + 2] = c.b + (1 - c.b) * w0;
          this.cometTailAlphas[tVerts] = a0;
          tVerts++;

          const o1 = tVerts * 3;
          this.cometTailPos[o1] = next[0];
          this.cometTailPos[o1 + 1] = next[1];
          this.cometTailPos[o1 + 2] = next[2];
          this.cometTailColors[o1] = c.r + (1 - c.r) * w1;
          this.cometTailColors[o1 + 1] = c.g + (1 - c.g) * w1;
          this.cometTailColors[o1 + 2] = c.b + (1 - c.b) * w1;
          this.cometTailAlphas[tVerts] = a1;
          tVerts++;

          prev = next;
        }
      }
    }
    this.cometHeadCount = hCount;
    this.cometTailVertCount = tVerts;

    let twCount = 0;
    for (let i = this.activeTwinkles.length - 1; i >= 0; i--) {
      const tw = this.activeTwinkles[i];
      // Freeze callout fade while user hovers this appearing avatar or live label
      if (tw.nodeIdx === this.hoveredIndex || tw.nodeIdx === this.hoveredLabelIndex) {
        tw.calloutUntilMs = Math.max(tw.calloutUntilMs, nowMs + 1400);
      }
      const flareAge = (nowMs - tw.startMs) / tw.durationMs;
      const calloutExpired = nowMs >= tw.calloutUntilMs;
      if (flareAge >= 1.0 && calloutExpired) {
        this.activeTwinkles.splice(i, 1);
        continue;
      }
      if (flareAge < 0 || flareAge >= 1.0) continue;
      const o = tw.nodeIdx * 3;
      this.twinklePos[twCount * 3] = pos[o];
      this.twinklePos[twCount * 3 + 1] = pos[o + 1];
      this.twinklePos[twCount * 3 + 2] = this.is3D ? pos[o + 2] : 0;
      this.twinkleColors[twCount * 3] = tw.r;
      this.twinkleColors[twCount * 3 + 1] = tw.g;
      this.twinkleColors[twCount * 3 + 2] = tw.b;
      this.twinkleAges[twCount] = flareAge;
      this.twinkleScales[twCount] = tw.scale;
      twCount++;
    }
    this.twinkleCount = twCount;
    for (let i = this.removedGhosts.length - 1; i >= 0; i--) {
      if (nowMs - this.removedGhosts[i].startMs >= this.removedGhosts[i].durationMs) {
        this.removedGhosts.splice(i, 1);
      }
    }
  }

  setShowAvatars(show: boolean): void {
    if (this.showAvatars === show) return;
    this.showAvatars = show;
    this.labelsDirty = true;
  }

  setShowLabels(show: boolean): void {
    this.showLabels = show;
    this.labelsDirty = true;
  }

  setShowClusterLabels(show: boolean): void {
    if (this.showClusterLabels === show) return;
    this.showClusterLabels = show;
    this.labelsDirty = true;
  }

  setExternalHoverPubKey(pubKey: string | null): void {
    const norm = pubKey ? pubKey.trim().toLowerCase() : null;
    this.externalHoverPubKey = norm;
    const nextIdx = norm && this.data ? (this.pubKeyToIndex.get(norm) ?? -1) : -1;
    if (nextIdx === this.externalHoverIndex) return;
    this.externalHoverIndex = nextIdx;
    this.rebuildHighlights();
    this.gpuBuffersDirty = true;
    this.labelsDirty = true;
  }

  setSelectedPubKey(pubKey: string, _spotlightIfExternal = false): void {
    if (!this.data) return;
    const idx = this.data.pubKeys.indexOf(pubKey.toLowerCase());
    const nextSel = idx >= 0 ? idx : -1;
    this.selectedIndex = nextSel;
    if (nextSel >= 0) {
      this.autoRotate = false;
    }
    if (this.spotlightIndex !== -1) {
      this.setSpotlight(-1, false);
    } else {
      this.rebuildHighlights();
    }
    this.callbacks.onSelectionChange?.(this.selectedIndex);
  }

  focusPubKey(pubKey: string): boolean {
    if (!this.data) return false;
    const idx = this.data.pubKeys.indexOf(pubKey.toLowerCase());
    if (idx < 0) return false;
    this.selectedIndex = idx;
    if (this.spotlightIndex !== -1) {
      this.setSpotlight(-1, false);
    } else {
      this.rebuildHighlights();
    }
    this.callbacks.onSelectionChange?.(this.selectedIndex);
    this.focusNode(idx);
    return true;
  }

  clearSelection(): void {
    const hadSel = this.selectedIndex !== -1;
    this.selectedIndex = -1;
    if (this.spotlightIndex !== -1) {
      this.setSpotlight(-1, false);
    } else if (hadSel) {
      this.rebuildHighlights();
    }
    if (hadSel) {
      this.callbacks.onSelectionChange?.(-1);
    }
  }

  clearSpotlight(): void {
    const hadSel = this.selectedIndex !== -1;
    this.selectedIndex = -1;
    if (this.spotlightIndex !== -1) {
      this.setSpotlight(-1, false);
    } else if (hadSel) {
      this.rebuildHighlights();
    }
    if (hadSel) {
      this.callbacks.onSelectionChange?.(-1);
    }
  }

  /**
   * Supply the full-graph, prioritized visible connections for the currently spotlighted node
   * fetched on demand from the graph worker.
   */
  setSpotlightConnections(result: SpotlightConnectionsResult): void {
    if (!this.data || this.spotlightIndex < 0 || this.spotlightIndex >= this.data.nodeCount) return;
    const activePk = this.data.pubKeys[this.spotlightIndex]?.toLowerCase();
    if (!activePk || activePk !== result.pubKey.toLowerCase()) return;
    this.spotlightCustomConnections = result;
    if (!this.spotlightFilterUserCustomized) {
      this.spotlightFilter = resolveInitialSpotlightFilter(result);
    }
    this.rebuildHighlights();
    this.rebuildParticles();
    this.rebuildHaloGeometry();
    this.emitSpotlightSummary(this.spotlightIndex);
    this.labelsDirty = true;
  }

  /**
   * Toggle which spotlight edge categories (mutual, outgoing following, incoming followers) are drawn.
   */
  setSpotlightFilter(filter: Partial<SpotlightFilter>): void {
    this.spotlightFilterUserCustomized = true;
    this.spotlightFilter = {
      mutual: filter.mutual ?? this.spotlightFilter.mutual,
      outgoing: filter.outgoing ?? this.spotlightFilter.outgoing,
      incoming: filter.incoming ?? this.spotlightFilter.incoming,
    };
    if (this.spotlightIndex >= 0 && this.data && this.spotlightIndex < this.data.nodeCount) {
      this.rebuildHighlights();
      this.rebuildParticles();
      this.rebuildHaloGeometry();
      this.emitSpotlightSummary(this.spotlightIndex);
      this.labelsDirty = true;
    }
  }

  private emitSpotlightSummary(idx: number): void {
    if (!this.data || idx < 0 || idx >= this.data.nodeCount) return;
    const pk = this.data.pubKeys[idx];
    const custom =
      this.spotlightCustomConnections &&
      this.spotlightCustomConnections.pubKey.toLowerCase() === pk.toLowerCase()
        ? this.spotlightCustomConnections
        : null;
    let mutualCount = 0;
    let outgoingCount = 0;
    let incomingCount = 0;
    if (custom) {
      mutualCount = custom.mutualCount;
      outgoingCount = custom.outgoingCount;
      incomingCount = custom.incomingCount;
    } else {
      for (let i = 0; i < this.spotlightLinks.length; i++) {
        const d = this.spotlightLinks[i].dir;
        if (d === 1) mutualCount++;
        else if (d === 2) outgoingCount++;
        else if (d === 3) incomingCount++;
      }
    }
    const cid = this.clusterIds[idx] ?? 0;
    this.callbacks.onSpotlightChange?.({
      index: idx,
      pubKey: pk,
      name: formatDisplayName(this.data.names[idx], pk, this.data.nip05s[idx]),
      isPlaceholder: !hasRealDisplayName(this.data.names[idx], this.data.nip05s[idx]),
      picture: this.data.pictures[idx],
      followingCount: this.data.followingCounts[idx],
      clusterId: cid,
      clusterLabel: this.clusterLabelFor(cid),
      mutualCount,
      outgoingCount,
      incomingCount,
      filter: { ...this.spotlightFilter },
    });
  }

  private setSpotlight(idx: number, focusCamera: boolean): void {
    if (!this.data) return;
    const nextPk =
      idx >= 0 && idx < this.data.nodeCount ? this.data.pubKeys[idx]?.toLowerCase() : null;
    if (nextPk !== this.spotlightPubKey) {
      this.spotlightCustomConnections = null;
      this.spotlightFilter = { ...DEFAULT_SPOTLIGHT_FILTER };
      this.spotlightFilterUserCustomized = false;
    }
    this.spotlightPubKey = nextPk;
    this.spotlightIndex = idx;
    this.rebuildHighlights();
    this.rebuildParticles();
    this.rebuildHaloGeometry();

    if (idx >= 0 && idx < this.data.nodeCount) {
      this.emitSpotlightSummary(idx);
      if (focusCamera) this.focusNode(idx);
    } else {
      this.callbacks.onSpotlightChange?.(null);
    }
  }

  resetCamera(): void {
    const { overviewDistance } = this.getCameraBounds();
    this.goalTargetX = this.graphCenterX;
    this.goalTargetY = this.graphCenterY;
    this.goalTargetZ = this.is3D ? this.graphCenterZ : 0;
    this.goalDistance = overviewDistance;
    this.goalCamX = this.graphCenterX;
    this.goalCamY = this.graphCenterY;
    this.goalCamZ = this.graphCenterZ + overviewDistance * 1.04;
    this.goalYaw = 0;
    this.goalPitch = 0;
    this.animatingCamera = true;
  }

  zoomBy(factor: number, smooth = true): void {
    this.autoRotate = false;
    const { max2DDistance, max3DRadius } = this.getCameraBounds();
    if (this.is3D && this.flyMode3D) {
      const { fx, fy, fz } = this.getCameraBasis();
      const baseX = this.animatingCamera ? this.goalCamX : this.camX;
      const baseY = this.animatingCamera ? this.goalCamY : this.camY;
      const baseZ = this.animatingCamera ? this.goalCamZ : this.camZ;
      const refDist = Math.max(
        130,
        Math.min(max3DRadius * 0.75, Math.hypot(baseX, baseY, baseZ) || this.defaultDistance)
      );
      const step = (1 - factor) * refDist * 0.72;
      let nx = baseX + fx * step;
      let ny = baseY + fy * step;
      let nz = baseZ + fz * step;
      const r = Math.hypot(nx, ny, nz);
      if (r > max3DRadius && r > 0) {
        const clamp = max3DRadius / r;
        nx *= clamp;
        ny *= clamp;
        nz *= clamp;
      }
      if (!smooth) {
        this.animatingCamera = false;
        this.camX = nx;
        this.camY = ny;
        this.camZ = nz;
      } else {
        this.goalCamX = nx;
        this.goalCamY = ny;
        this.goalCamZ = nz;
        this.goalYaw = this.yaw;
        this.goalPitch = this.pitch;
        this.animatingCamera = true;
      }
      this.webglDirty = true;
      this.labelsDirty = true;
      return;
    }
    const maxDist = this.is3D ? max3DRadius : max2DDistance;
    if (!smooth) {
      this.animatingCamera = false;
      this.distance = Math.max(25, Math.min(maxDist, this.distance * factor));
      if (this.is3D) this.syncOrbitCamPosition();
    } else {
      if (!this.animatingCamera) {
        this.goalTargetX = this.targetX;
        this.goalTargetY = this.targetY;
        this.goalTargetZ = this.targetZ;
        this.goalDistance = this.distance;
        this.goalYaw = this.yaw;
        this.goalPitch = this.pitch;
      }
      this.goalDistance = Math.max(25, Math.min(maxDist, this.goalDistance * factor));
      this.animatingCamera = true;
    }
    this.webglDirty = true;
    this.labelsDirty = true;
  }

  focusCluster(clusterId: number): void {
    const info = this.clusterInfoById.get(clusterId);
    if (!info) return;
    if (this.is3D) {
      this.flyToTarget(info.cx, info.cy, info.cz, Math.max(165, info.radius * 2.5));
    } else {
      this.goalTargetX = info.cx;
      this.goalTargetY = info.cy;
      this.goalTargetZ = 0;
      this.goalDistance = Math.max(180, info.radius * 3.1);
      this.animatingCamera = true;
      this.autoRotate = false;
    }
  }

  focusNode(index: number): void {
    if (!this.data || index < 0 || index >= this.data.nodeCount) return;
    const nx = this.positions[index * 3];
    const ny = this.positions[index * 3 + 1];
    const nz = this.is3D ? this.positions[index * 3 + 2] : 0;
    if (this.is3D) {
      this.flyToTarget(nx, ny, nz, 140);
    } else {
      this.goalTargetX = nx;
      this.goalTargetY = ny;
      this.goalTargetZ = 0;
      this.goalDistance = Math.min(this.distance, 210);
      this.animatingCamera = true;
      this.autoRotate = false;
    }
  }

  centerOnScreenPoint(px: number, py: number): void {
    if (!this.data || this.pointerLocked) return;
    if (this.pickVoidArrow(px, py)) return;

    const labelBox = this.pickLabelBox(px, py);
    const avatarEntry = labelBox ? null : this.pickAvatarEntry(px, py);
    const hit = labelBox ? labelBox.idx : avatarEntry ? avatarEntry.idx : this.pickNode(px, py);

    this.panVelX = 0;
    this.panVelY = 0;
    this.panVelZ = 0;
    this.autoRotate = false;
    this.lastCameraInputMs = performance.now();

    if (hit >= 0 && hit < this.data.nodeCount) {
      const nx = this.positions[hit * 3];
      const ny = this.positions[hit * 3 + 1];
      const nz = this.is3D ? this.positions[hit * 3 + 2] : 0;
      if (this.is3D && this.flyMode3D) {
        this.turnTowardPoint(nx, ny, nz);
      } else {
        this.goalTargetX = nx;
        this.goalTargetY = ny;
        this.goalTargetZ = nz;
        this.goalDistance = this.distance;
        this.goalYaw = this.yaw;
        this.goalPitch = this.pitch;
        this.animatingCamera = true;
      }
      this.webglDirty = true;
      this.labelsDirty = true;
      this.callbacks.onDoubleClickNode?.(hit);
      return;
    }

    const { max3DRadius } = this.getCameraBounds();
    if (this.is3D && this.flyMode3D) {
      const basis = this.getCameraBasis();
      const safeW = Math.max(1, this.width);
      const safeH = Math.max(1, this.height);
      const aspect = safeW / safeH;
      const ndcX = (px / safeW) * 2 - 1;
      const ndcY = 1 - (py / safeH) * 2;
      const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
      const rayX = basis.fx + basis.rx * (ndcX * tanHalfFov * aspect) + basis.ux * (ndcY * tanHalfFov);
      const rayY = basis.fy + basis.ry * (ndcX * tanHalfFov * aspect) + basis.uy * (ndcY * tanHalfFov);
      const rayZ = basis.fz + basis.rz * (ndcX * tanHalfFov * aspect) + basis.uz * (ndcY * tanHalfFov);
      this.turnTowardPoint(this.camX + rayX * 200, this.camY + rayY * 200, this.camZ + rayZ * 200);
      this.webglDirty = true;
      this.labelsDirty = true;
      return;
    }

    const target = computeDoubleClickWorldTarget({
      is3D: this.is3D,
      px,
      py,
      width: this.width,
      height: this.height,
      targetX: this.targetX,
      targetY: this.targetY,
      targetZ: this.targetZ,
      distance: this.distance,
      basis: this.is3D ? this.getCameraBasis() : undefined,
      max3DRadius,
    });
    this.goalTargetX = target.targetX;
    this.goalTargetY = target.targetY;
    this.goalTargetZ = target.targetZ;
    this.goalDistance = this.distance;
    this.goalYaw = this.yaw;
    this.goalPitch = this.pitch;
    this.animatingCamera = true;
    this.webglDirty = true;
    this.labelsDirty = true;
  }

  private rebuildHaloGeometry(): void {
    if (!this.data || this.colorMode !== "clusters" || this.clusterInfos.length === 0 || this.positions.length === 0) {
      this.haloVertCount = 0;
      this.halosDirty = true;
      return;
    }

    const N = this.data.nodeCount;
    const pos = this.positions;
    const count = this.clusterInfos.length;
    const idToSlot = new Int32Array(Math.max(this.clusterCount, MAX_HALO_CLUSTERS)).fill(-1);
    for (let s = 0; s < count; s++) idToSlot[this.clusterInfos[s].id] = s;

    const sumX = new Float64Array(count);
    const sumY = new Float64Array(count);
    const sumZ = new Float64Array(count);
    const cnt = new Uint32Array(count);

    for (let i = 0; i < N; i++) {
      if (i === this.data.rootIndex) continue;
      const c: number = this.clusterIds[i];
      if (c >= idToSlot.length) continue;
      const slot = idToSlot[c];
      if (slot < 0) continue;
      sumX[slot] += pos[i * 3];
      sumY[slot] += pos[i * 3 + 1];
      sumZ[slot] += this.is3D ? pos[i * 3 + 2] : 0;
      cnt[slot]++;
    }

    for (let s = 0; s < count; s++) {
      if (cnt[s] > 0) {
        this.clusterInfos[s].cx = sumX[s] / cnt[s];
        this.clusterInfos[s].cy = sumY[s] / cnt[s];
        this.clusterInfos[s].cz = this.is3D ? sumZ[s] / cnt[s] : 0;
      }
    }

    // Compute RMS spread per cluster so halos hug each cluster tightly
    const sumD2 = new Float64Array(count);
    for (let i = 0; i < N; i++) {
      if (i === this.data.rootIndex) continue;
      const c: number = this.clusterIds[i];
      if (c >= idToSlot.length) continue;
      const slot = idToSlot[c];
      if (slot < 0) continue;
      const dx = pos[i * 3] - this.clusterInfos[slot].cx;
      const dy = pos[i * 3 + 1] - this.clusterInfos[slot].cy;
      const dz = this.is3D ? pos[i * 3 + 2] - this.clusterInfos[slot].cz : 0;
      sumD2[slot] += dx * dx + dy * dy + dz * dz;
    }

    // Update RMS radius for every clusterInfo (used by focusCluster), and select up to
    // MAX_HALO_CLUSTERS largest clusters (always including root's primary cluster) for GPU nebula halos
    // to keep fragment fill-rate fast on mobile GPUs and software WebGL.
    const rootCid = this.clusterIds[this.data.rootIndex] ?? -1;
    const haloSlots: number[] = [];
    let rootSlot = -1;
    for (let s = 0; s < count; s++) {
      if (cnt[s] <= 0) continue;
      const rms = Math.sqrt(sumD2[s] / cnt[s]);
      this.clusterInfos[s].radius = Math.max(32, Math.min(240, rms * 1.38));
      if (cnt[s] < 6) continue;
      if (this.clusterInfos[s].id === rootCid) {
        rootSlot = s;
      } else if (haloSlots.length < MAX_HALO_CLUSTERS) {
        haloSlots.push(s);
      }
    }
    if (rootSlot >= 0) {
      if (haloSlots.length >= MAX_HALO_CLUSTERS) haloSlots.pop();
      haloSlots.unshift(rootSlot);
    }

    const eligibleHalos = haloSlots.length;
    this.ensureHaloCapacity(eligibleHalos);

    // Scale additive halo intensity & radius gracefully when many communities are present
    const densityAtten = Math.min(1, Math.sqrt(10 / Math.max(10, eligibleHalos)));
    const baseAlpha =
      0.17 * (this.spotlightIndex >= 0 ? SPOTLIGHT_DIM.haloAlphaScale : 1.0) * densityAtten;
    const radiusMult = eligibleHalos > 16 ? 1.24 : 1.42;
    let v = 0;
    for (let k = 0; k < eligibleHalos; k++) {
      const s = haloSlots[k];
      const info = this.clusterInfos[s];
      const haloR = info.radius * radiusMult;
      const [cr, cg, cb] = info.colorRgb;

      for (let q = 0; q < 6; q++) {
        const [ux, uy] = QUAD_CORNERS[q];
        this.haloCenters[v * 3] = info.cx;
        this.haloCenters[v * 3 + 1] = info.cy;
        this.haloCenters[v * 3 + 2] = info.cz;
        this.haloCorners[v * 2] = ux;
        this.haloCorners[v * 2 + 1] = uy;
        this.haloRadii[v] = haloR;
        this.haloColors[v * 3] = cr;
        this.haloColors[v * 3 + 1] = cg;
        this.haloColors[v * 3 + 2] = cb;
        this.haloAlphas[v] = baseAlpha;
        v++;
      }
    }
    this.haloVertCount = v;
    this.halosDirty = true;
  }

  private rebuildParticles(): void {
    if (!this.data) return;
    // Keep synthetic moving dots disabled (both ambient and connection spotlight)
    // so crisp static directional lines & arrowheads show connections cleanly.
    this.particleCount = 0;
    this.partSrc = new Float32Array(0);
    this.partDst = new Float32Array(0);
    this.partPhase = new Float32Array(0);
    this.partColors = new Float32Array(0);
    this.partEdgeIdx = new Int32Array(0);
    this.partReverse = new Uint8Array(0);
    this.particlesDirty = true;
  }

  private syncEdgeGeometry(): void {
    if (!this.data) return;
    const E = this.data.edgeCount;
    const edges = this.data.edges;
    const pos = this.positions;
    const ep = this.edgePos;

    for (let e = 0; e < E; e++) {
      const u = edges[e * 2] * 3;
      const v = edges[e * 2 + 1] * 3;
      const o = e * 6;
      ep[o] = pos[u];
      ep[o + 1] = pos[u + 1];
      ep[o + 2] = pos[u + 2];
      ep[o + 3] = pos[v];
      ep[o + 4] = pos[v + 1];
      ep[o + 5] = pos[v + 2];
    }

    for (let p = 0; p < this.particleCount; p++) {
      const e = this.partEdgeIdx[p];
      const rev = this.partReverse[p];
      const u = edges[e * 2 + (rev ? 1 : 0)] * 3;
      const v = edges[e * 2 + (rev ? 0 : 1)] * 3;
      const po = p * 3;
      this.partSrc[po] = pos[u];
      this.partSrc[po + 1] = pos[u + 1];
      this.partSrc[po + 2] = pos[u + 2];
      this.partDst[po] = pos[v];
      this.partDst[po + 1] = pos[v + 1];
      this.partDst[po + 2] = pos[v + 2];
    }
  }

  private rebuildHighlights(): void {
    if (!this.data) return;
    const data = this.data;
    const N = data.nodeCount;
    const E = data.edgeCount;
    const edges = data.edges;
    const active = this.spotlightIndex;

    this.spotlightNeighbors.clear();
    this.spotlightNeighborDir.clear();
    this.spotlightLinks = [];

    if (active >= 0) {
      this.spotlightNeighbors.add(active);
      const activePk = data.pubKeys[active]?.toLowerCase();
      const custom =
        activePk &&
        this.spotlightCustomConnections &&
        this.spotlightCustomConnections.pubKey.toLowerCase() === activePk
          ? this.spotlightCustomConnections
          : null;

      if (custom) {
        const selected = selectSpotlightConnections(custom.connections, this.spotlightFilter, 180);
        for (let k = 0; k < selected.length; k++) {
          const conn = selected[k];
          const other = this.pubKeyToIndex.get(conn.pubKey.toLowerCase());
          if (other === undefined || other === active || other < 0 || other >= N) continue;
          this.spotlightNeighbors.add(other);
          this.spotlightNeighborDir.set(other, conn.dir);
          // Follow convention u -> v (follower -> followed): incoming points other -> active.
          const u = conn.dir === 3 ? other : active;
          const v = conn.dir === 3 ? active : other;
          this.spotlightLinks.push({ u, v, dir: conn.dir });
        }
      } else {
        const f = this.spotlightFilter;
        for (let e = 0; e < E; e++) {
          const u = edges[e * 2];
          const v = edges[e * 2 + 1];
          if (u === active || v === active) {
            const other = u === active ? v : u;
            const isMutual = (data.edgeFlags[e] & 1) !== 0;
            const dir: 1 | 2 | 3 = isMutual ? 1 : u === active ? 2 : 3;
            if (
              (dir === 1 && !f.mutual) ||
              (dir === 2 && !f.outgoing) ||
              (dir === 3 && !f.incoming)
            ) {
              continue;
            }
            this.spotlightNeighbors.add(other);
            this.spotlightLinks.push({ u, v, dir });
            // Promote to mutual if both one-way edges happen to exist
            const prev = this.spotlightNeighborDir.get(other);
            if (prev === undefined || dir === 1) {
              this.spotlightNeighborDir.set(other, dir);
            } else if (prev !== dir) {
              this.spotlightNeighborDir.set(other, 1);
            }
          }
        }
      }
    }

    for (let i = 0; i < N; i++) {
      if (i === this.externalHoverIndex) {
        this.nodeHighlights[i] = 2.0;
      } else if (i === active) {
        this.nodeHighlights[i] = 2.0;
      } else if (active >= 0) {
        this.nodeHighlights[i] = this.spotlightNeighbors.has(i) ? 1.0 : -1.0;
      } else if (i === this.selectedIndex) {
        this.nodeHighlights[i] = 2.0;
      } else if (i === data.rootIndex) {
        this.nodeHighlights[i] = 1.0;
      } else {
        this.nodeHighlights[i] = 0.0;
      }
    }

    this.highlightDirty = true;
    this.labelsDirty = true;
  }

  private updateCameraMatrix(dtSec = 0.016): void {
    const is3DFly = this.is3D && this.flyMode3D;
    if (this.animatingCamera) {
      const k = 1 - Math.exp(-Math.min(dtSec, 0.08) * 10.5);
      if (is3DFly) {
        this.camX += (this.goalCamX - this.camX) * k;
        this.camY += (this.goalCamY - this.camY) * k;
        this.camZ += (this.goalCamZ - this.camZ) * k;
        const yawDiff = Math.atan2(
          Math.sin(this.goalYaw - this.yaw),
          Math.cos(this.goalYaw - this.yaw)
        );
        this.yaw += yawDiff * k;
        this.pitch += (this.goalPitch - this.pitch) * k;
        if (
          Math.abs(this.goalCamX - this.camX) < 0.25 &&
          Math.abs(this.goalCamY - this.camY) < 0.25 &&
          Math.abs(this.goalCamZ - this.camZ) < 0.25 &&
          Math.abs(yawDiff) < 0.002 &&
          Math.abs(this.goalPitch - this.pitch) < 0.002
        ) {
          this.animatingCamera = false;
        }
      } else {
        this.targetX += (this.goalTargetX - this.targetX) * k;
        this.targetY += (this.goalTargetY - this.targetY) * k;
        this.targetZ += (this.goalTargetZ - this.targetZ) * k;
        this.distance += (this.goalDistance - this.distance) * k;
        if (this.is3D) {
          const yawDiff = Math.atan2(
            Math.sin(this.goalYaw - this.yaw),
            Math.cos(this.goalYaw - this.yaw)
          );
          this.yaw += yawDiff * k;
          this.pitch += (this.goalPitch - this.pitch) * k;
          if (
            Math.abs(this.goalTargetX - this.targetX) < 0.25 &&
            Math.abs(this.goalTargetY - this.targetY) < 0.25 &&
            Math.abs(this.goalTargetZ - this.targetZ) < 0.25 &&
            Math.abs(this.goalDistance - this.distance) < 0.5 &&
            Math.abs(yawDiff) < 0.002 &&
            Math.abs(this.goalPitch - this.pitch) < 0.002
          ) {
            this.animatingCamera = false;
          }
        } else if (
          Math.abs(this.goalTargetX - this.targetX) < 0.2 &&
          Math.abs(this.goalTargetY - this.targetY) < 0.2 &&
          Math.abs(this.goalTargetZ - this.targetZ) < 0.2 &&
          Math.abs(this.goalDistance - this.distance) < 0.5
        ) {
          this.animatingCamera = false;
        }
      }
    }

    const aspect = this.width / Math.max(1, this.height);
    const { perspectiveFar, orthoHalfDepth } = this.getCameraBounds();
    if (this.is3D) {
      if (!is3DFly) {
        this.syncOrbitCamPosition();
      }
      const near = is3DFly ? 2.0 : Math.max(2, this.distance * 0.002);
      mat4Perspective(this.projMat, Math.PI / 3.4, aspect, near, perspectiveFar);
      const { fx, fy, fz } = this.getCameraBasis();
      mat4LookAt(
        this.viewMat,
        this.camX,
        this.camY,
        this.camZ,
        this.camX + fx,
        this.camY + fy,
        this.camZ + fz
      );
      mat4Multiply(this.mvpMat, this.projMat, this.viewMat);
    } else {
      const halfH = this.distance * 0.52;
      const halfW = halfH * aspect;
      mat4Ortho(
        this.projMat,
        this.targetX - halfW,
        this.targetX + halfW,
        this.targetY - halfH,
        this.targetY + halfH,
        -orthoHalfDepth,
        orthoHalfDepth
      );
      this.mvpMat.set(this.projMat);
    }
  }

  private getNodePointScale(): number {
    const N = this.data?.nodeCount ?? 500;
    const density =
      N > 200_000 ? 0.76 : N > 40_000 ? 0.84 : N > 15_000 ? 0.94 : N > 4_000 ? 1.02 : 1.12;
    const heightScale = Math.max(0.75, Math.min(1.25, this.height / 760));
    if (this.is3D) {
      return this.defaultDistance * 1.04 * density * heightScale;
    }
    const zoomRatio = this.defaultDistance / Math.max(25, this.distance);
    return Math.pow(Math.max(0.45, zoomRatio), 0.46) * density * heightScale;
  }

  private projectSingleNode(i: number, hw: number, hh: number, nodeScale: number): void {
    const m = this.mvpMat;
    const pos = this.positions;
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = this.is3D ? pos[i * 3 + 2] : 0;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0.001) {
      this.screenZ[i] = 2;
      this.rawScreenR[i] = 0;
      return;
    }
    const invW = 1 / cw;
    this.screenX[i] = (cx * invW + 1) * hw;
    this.screenY[i] = (1 - cy * invW) * hh;
    this.screenZ[i] = cz * invW;
    const rawR = this.is3D
      ? this.nodeSizes[i] * nodeScale * invW * 0.5
      : this.nodeSizes[i] * nodeScale * 0.5;
    this.rawScreenR[i] = rawR;
    this.screenR[i] = Math.min(22, Math.max(1.2, rawR));
  }

  private projectNodes(): void {
    if (!this.data) return;
    const N = this.data.nodeCount;
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const nodeScale = this.getNodePointScale();
    for (let i = 0; i < N; i++) {
      this.projectSingleNode(i, hw, hh, nodeScale);
    }
    this.fullProjectionDirty = false;
  }

  /**
   * Build a flat CSR spatial grid (`32x32` in 2D, `16x16x16` in 3D) for both all nodes
   * and picture-bearing nodes. Rebuilt lazily only when `positions` or `is3D` change (<2ms for 100k nodes),
   * enabling O(1)-cell hover picking and frustum-culled avatar discovery with zero full-graph scans.
   */
  private ensureSpatialIndex(): void {
    if (!this.data || (!this.spatialDirty && this.spatialIs3D === this.is3D)) return;
    const data = this.data;
    const N = data.nodeCount;
    const pos = this.positions;
    if (N === 0 || pos.length < N * 3) {
      this.spatialDirty = false;
      this.spatialIs3D = this.is3D;
      this.spatialOffsets = new Int32Array(0);
      this.spatialNodes = new Uint32Array(0);
      this.spatialNonEmptyCells = new Int32Array(0);
      this.spatialPicOffsets = new Int32Array(0);
      this.spatialPicNodes = new Uint32Array(0);
      this.spatialPicNonEmptyCells = new Int32Array(0);
      return;
    }

    const dim = this.is3D ? 16 : 32;
    const cellCount = this.is3D ? dim * dim * dim : dim * dim;
    const pad = 4;
    const minX = this.graphCenterX - Math.max(10, this.graphHalfWidth) - pad;
    const spanX = Math.max(20, this.graphHalfWidth * 2 + pad * 2);
    const minY = this.graphCenterY - Math.max(10, this.graphHalfHeight) - pad;
    const spanY = Math.max(20, this.graphHalfHeight * 2 + pad * 2);
    let minZ = -10;
    let spanZ = 20;
    if (this.is3D) {
      let loZ = Infinity;
      let hiZ = -Infinity;
      for (let i = 0; i < N; i++) {
        const z = pos[i * 3 + 2];
        if (z < loZ) loZ = z;
        if (z > hiZ) hiZ = z;
      }
      minZ = loZ - pad;
      spanZ = Math.max(20, hiZ - loZ + pad * 2);
    }

    const invW = dim / spanX;
    const invH = dim / spanY;
    const invD = this.is3D ? dim / spanZ : 0;
    const dimMinus1 = dim - 1;
    const dimSq = dim * dim;

    const counts = new Int32Array(cellCount);
    const picCounts = new Int32Array(cellCount);
    const nodeCells = new Int32Array(N);
    const pics = data.pictures;
    let totalPics = 0;

    if (this.is3D) {
      for (let i = 0; i < N; i++) {
        const o = i * 3;
        let gx = Math.floor((pos[o] - minX) * invW);
        let gy = Math.floor((pos[o + 1] - minY) * invH);
        let gz = Math.floor((pos[o + 2] - minZ) * invD);
        if (gx < 0) gx = 0;
        else if (gx > dimMinus1) gx = dimMinus1;
        if (gy < 0) gy = 0;
        else if (gy > dimMinus1) gy = dimMinus1;
        if (gz < 0) gz = 0;
        else if (gz > dimMinus1) gz = dimMinus1;
        const c = gx + gy * dim + gz * dimSq;
        nodeCells[i] = c;
        counts[c]++;
        if (pics[i]) {
          picCounts[c]++;
          totalPics++;
        }
      }
    } else {
      for (let i = 0; i < N; i++) {
        const o = i * 3;
        let gx = Math.floor((pos[o] - minX) * invW);
        let gy = Math.floor((pos[o + 1] - minY) * invH);
        if (gx < 0) gx = 0;
        else if (gx > dimMinus1) gx = dimMinus1;
        if (gy < 0) gy = 0;
        else if (gy > dimMinus1) gy = dimMinus1;
        const c = gx + gy * dim;
        nodeCells[i] = c;
        counts[c]++;
        if (pics[i]) {
          picCounts[c]++;
          totalPics++;
        }
      }
    }

    const offsets = new Int32Array(cellCount + 1);
    const picOffsets = new Int32Array(cellCount + 1);
    let acc = 0;
    let picAcc = 0;
    let nonEmptyCount = 0;
    let picNonEmptyCount = 0;
    for (let c = 0; c < cellCount; c++) {
      offsets[c] = acc;
      picOffsets[c] = picAcc;
      if (counts[c] > 0) nonEmptyCount++;
      if (picCounts[c] > 0) picNonEmptyCount++;
      acc += counts[c];
      picAcc += picCounts[c];
    }
    offsets[cellCount] = acc;
    picOffsets[cellCount] = picAcc;

    const nonEmpty = new Int32Array(nonEmptyCount);
    const picNonEmpty = new Int32Array(picNonEmptyCount);
    let neIdx = 0;
    let pneIdx = 0;
    for (let c = 0; c < cellCount; c++) {
      if (counts[c] > 0) nonEmpty[neIdx++] = c;
      if (picCounts[c] > 0) picNonEmpty[pneIdx++] = c;
    }

    const cursor = offsets.slice(0, cellCount);
    const picCursor = picOffsets.slice(0, cellCount);
    const nodes = new Uint32Array(N);
    const picNodes = new Uint32Array(totalPics);
    for (let i = 0; i < N; i++) {
      const c = nodeCells[i];
      nodes[cursor[c]++] = i;
      if (pics[i]) {
        picNodes[picCursor[c]++] = i;
      }
    }

    // Order each cell's picture nodes by follower count descending so fair per-cell
    // viewport sampling always evaluates the highest-prominence stars in every region.
    const followers = data.followerCounts;
    for (let ci = 0; ci < picNonEmpty.length; ci++) {
      const c = picNonEmpty[ci];
      const start = picOffsets[c];
      const end = picOffsets[c + 1];
      const len = end - start;
      if (len <= 1) continue;
      if (len <= 24) {
        for (let a = start + 1; a < end; a++) {
          const v = picNodes[a];
          const fv = followers[v];
          let b = a - 1;
          while (b >= start && followers[picNodes[b]] < fv) {
            picNodes[b + 1] = picNodes[b];
            b--;
          }
          picNodes[b + 1] = v;
        }
      } else {
        picNodes.subarray(start, end).sort((a, b) => followers[b] - followers[a]);
      }
    }

    this.spatialDim = dim;
    this.spatialMinX = minX;
    this.spatialMinY = minY;
    this.spatialMinZ = minZ;
    this.spatialCellW = spanX / dim;
    this.spatialCellH = spanY / dim;
    this.spatialCellD = this.is3D ? spanZ / dim : 0;
    this.spatialInvW = invW;
    this.spatialInvH = invH;
    this.spatialInvD = invD;
    this.spatialCellRadius = 0.5 * Math.hypot(this.spatialCellW, this.spatialCellH, this.spatialCellD);
    this.spatialOffsets = offsets;
    this.spatialNodes = nodes;
    this.spatialNonEmptyCells = nonEmpty;
    this.spatialPicOffsets = picOffsets;
    this.spatialPicNodes = picNodes;
    this.spatialPicNonEmptyCells = picNonEmpty;
    this.spatialIs3D = this.is3D;
    this.spatialDirty = false;
  }

  /**
   * Fast overlay-only projection for huge graphs (N > 15,000) during active 60fps camera orbit/drag.
   * WebGL already projects all N vertices on the GPU; JS only projects top hubs, labels,
   * spotlight neighbors, and active live actors (<350 nodes -> <0.05ms even at 100k nodes).
   * Zoomed-in avatar candidates are queried directly from the spatial grid in renderOverlay().
   */
  private projectOverlaySubset(): void {
    if (!this.data) return;
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const nodeScale = this.getNodePointScale();

    this.projectSingleNode(this.data.rootIndex, hw, hh, nodeScale);
    if (this.hoveredIndex >= 0) this.projectSingleNode(this.hoveredIndex, hw, hh, nodeScale);
    if (this.externalHoverIndex >= 0) {
      this.projectSingleNode(this.externalHoverIndex, hw, hh, nodeScale);
    }
    if (this.hoveredLabelIndex >= 0 && this.hoveredLabelIndex !== this.hoveredIndex) {
      this.projectSingleNode(this.hoveredLabelIndex, hw, hh, nodeScale);
    }
    if (this.selectedIndex >= 0) this.projectSingleNode(this.selectedIndex, hw, hh, nodeScale);
    if (this.spotlightIndex >= 0) {
      this.projectSingleNode(this.spotlightIndex, hw, hh, nodeScale);
      for (const nb of this.spotlightNeighbors) {
        this.projectSingleNode(nb, hw, hh, nodeScale);
      }
    }
    for (let i = 0; i < this.activeTwinkles.length; i++) {
      this.projectSingleNode(this.activeTwinkles[i].nodeIdx, hw, hh, nodeScale);
    }
    for (let i = 0; i < this.activeComets.length; i++) {
      this.projectSingleNode(this.activeComets[i].srcIdx, hw, hh, nodeScale);
      this.projectSingleNode(this.activeComets[i].dstIdx, hw, hh, nodeScale);
    }
    if (this.showClusterLabels) {
      for (let i = 0; i < this.clusterRepIndices.length; i++) {
        this.projectSingleNode(this.clusterRepIndices[i], hw, hh, nodeScale);
      }
      for (let i = 0; i < this.topLabelIndices.length; i++) {
        this.projectSingleNode(this.topLabelIndices[i], hw, hh, nodeScale);
      }
    }
    if (this.showAvatars) {
      for (let i = 0; i < this.topAvatarIndices.length; i++) {
        this.projectSingleNode(this.topAvatarIndices[i], hw, hh, nodeScale);
      }
      const nodeCount = this.data.nodeCount;
      for (const idx of this.avatarAnim.keys()) {
        if (idx >= 0 && idx < nodeCount) {
          this.projectSingleNode(idx, hw, hh, nodeScale);
        }
      }
    }
    this.fullProjectionDirty = true;
  }

  private projectPoint(x: number, y: number, z: number): [number, number, number, number] | null {
    const m = this.mvpMat;
    const pz = this.is3D ? z : 0;
    const cx = m[0] * x + m[4] * y + m[8] * pz + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * pz + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * pz + m[14];
    const cw = m[3] * x + m[7] * y + m[11] * pz + m[15];
    if (cw <= 0.001) return null;
    const invW = 1 / cw;
    const sx = (cx * invW + 1) * this.width * 0.5;
    const sy = (1 - cy * invW) * this.height * 0.5;
    return [sx, sy, cz * invW, cw];
  }

  private pickLabelBox(x: number, y: number) {
    const pad = 5;
    for (let i = this.drawnLabelBoxes.length - 1; i >= 0; i--) {
      const b = this.drawnLabelBoxes[i];
      if (x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad) {
        return b;
      }
    }
    return null;
  }

  private findDrawnLabelBox(idx: number) {
    for (let i = this.drawnLabelBoxes.length - 1; i >= 0; i--) {
      if (this.drawnLabelBoxes[i].idx === idx) return this.drawnLabelBoxes[i];
    }
    return null;
  }

  private pickLabel(x: number, y: number): number {
    return this.pickLabelBox(x, y)?.idx ?? -1;
  }

  private pickAvatarEntry(x: number, y: number) {
    for (let i = this.drawnAvatars.length - 1; i >= 0; i--) {
      const a = this.drawnAvatars[i];
      const dx = x - a.x;
      const dy = y - a.y;
      const hitR = Math.max(a.r + 6, 16);
      if (dx * dx + dy * dy <= hitR * hitR) {
        return a;
      }
    }
    return null;
  }

  private pickAvatar(x: number, y: number): number {
    return this.pickAvatarEntry(x, y)?.idx ?? -1;
  }

  private pickNode(x: number, y: number): number {
    if (!this.data) return -1;
    const N = this.data.nodeCount;
    let best = -1;
    let bestZ = 2;
    let bestDistSq = Infinity;

    // For large graphs, use the flat CSR spatial grid instead of projecting & scanning all N nodes
    if (N > 15_000 && this.positions.length >= N * 3) {
      this.ensureSpatialIndex();
      const hw = this.width * 0.5;
      const hh = this.height * 0.5;
      const nodeScale = this.getNodePointScale();
      const m = this.mvpMat;
      const pos = this.positions;
      const sizes = this.nodeSizes;
      const offsets = this.spatialOffsets;
      const nodes = this.spatialNodes;
      const dim = this.spatialDim;
      const dimMinus1 = dim - 1;

      const testCell = (cell: number) => {
        const start = offsets[cell];
        const end = offsets[cell + 1];
        for (let k = start; k < end; k++) {
          const i = nodes[k];
          const o = i * 3;
          const px = pos[o];
          const py = pos[o + 1];
          const pz = this.is3D ? pos[o + 2] : 0;
          const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
          if (cw <= 0.001) continue;
          const invW = 1 / cw;
          const sz = (m[2] * px + m[6] * py + m[10] * pz + m[14]) * invW;
          if (sz < -1 || sz > 1) continue;
          const sx = ((m[0] * px + m[4] * py + m[8] * pz + m[12]) * invW + 1) * hw;
          const sy = (1 - (m[1] * px + m[5] * py + m[9] * pz + m[13]) * invW) * hh;
          const dx = sx - x;
          const dy = sy - y;
          const rawR = this.is3D ? sizes[i] * nodeScale * invW * 0.5 : sizes[i] * nodeScale * 0.5;
          const sr = Math.min(22, Math.max(1.2, rawR));
          const hitR = Math.max(sr + 6, 11);
          const d2 = dx * dx + dy * dy;
          if (d2 <= hitR * hitR) {
            if (sz < bestZ - 0.01 || (Math.abs(sz - bestZ) <= 0.01 && d2 < bestDistSq)) {
              best = i;
              bestZ = sz;
              bestDistSq = d2;
              this.screenX[i] = sx;
              this.screenY[i] = sy;
              this.screenZ[i] = sz;
              this.rawScreenR[i] = rawR;
              this.screenR[i] = sr;
            }
          }
        }
      };

      if (!this.is3D) {
        const aspect = this.width / Math.max(1, this.height);
        const halfH = this.distance * 0.52;
        const halfW = halfH * aspect;
        const ndcX = (x / Math.max(1, this.width)) * 2 - 1;
        const ndcY = 1 - (y / Math.max(1, this.height)) * 2;
        const wx = this.targetX + ndcX * halfW;
        const wy = this.targetY + ndcY * halfH;
        const worldPad = (30 * (this.distance * 1.04)) / Math.max(1, this.height);
        const gx0 = Math.max(0, Math.min(dimMinus1, Math.floor((wx - worldPad - this.spatialMinX) * this.spatialInvW)));
        const gx1 = Math.max(0, Math.min(dimMinus1, Math.floor((wx + worldPad - this.spatialMinX) * this.spatialInvW)));
        const gy0 = Math.max(0, Math.min(dimMinus1, Math.floor((wy - worldPad - this.spatialMinY) * this.spatialInvH)));
        const gy1 = Math.max(0, Math.min(dimMinus1, Math.floor((wy + worldPad - this.spatialMinY) * this.spatialInvH)));
        for (let gy = gy0; gy <= gy1; gy++) {
          const row = gy * dim;
          for (let gx = gx0; gx <= gx1; gx++) {
            testCell(row + gx);
          }
        }
        return best;
      }

      // 3D spatial ray-cone culling across non-empty 16x16x16 grid cells (~400 cells vs 100k nodes)
      const aspect = this.width / Math.max(1, this.height);
      const ndcX = (x / Math.max(1, this.width)) * 2 - 1;
      const ndcY = 1 - (y / Math.max(1, this.height)) * 2;
      const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
      const { fx, fy, fz, rx, ry, rz, ux, uy, uz } = this.getCameraBasis();
      let dirX = fx + rx * (ndcX * tanHalfFov * aspect) + ux * (ndcY * tanHalfFov);
      let dirY = fy + ry * (ndcX * tanHalfFov * aspect) + uy * (ndcY * tanHalfFov);
      let dirZ = fz + rz * (ndcX * tanHalfFov * aspect) + uz * (ndcY * tanHalfFov);
      const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
      dirX /= dirLen;
      dirY /= dirLen;
      dirZ /= dirLen;

      const tanCone = (32 / Math.max(1, this.height)) * 2 * tanHalfFov;
      const cellR = this.spatialCellRadius;
      const dimSq = dim * dim;
      const nonEmpty = this.spatialNonEmptyCells;
      for (let idx = 0; idx < nonEmpty.length; idx++) {
        const c = nonEmpty[idx];
        const gz = Math.floor(c / dimSq);
        const rem = c - gz * dimSq;
        const gy = Math.floor(rem / dim);
        const gx = rem - gy * dim;
        const ccx = this.spatialMinX + (gx + 0.5) * this.spatialCellW;
        const ccy = this.spatialMinY + (gy + 0.5) * this.spatialCellH;
        const ccz = this.spatialMinZ + (gz + 0.5) * this.spatialCellD;
        const vx = ccx - this.camX;
        const vy = ccy - this.camY;
        const vz = ccz - this.camZ;
        const t = vx * dirX + vy * dirY + vz * dirZ;
        if (t < -cellR) continue;
        const perpSq = vx * vx + vy * vy + vz * vz - t * t;
        const coneR = Math.max(0, t) * tanCone + cellR;
        if (perpSq > coneR * coneR) continue;
        testCell(c);
      }
      return best;
    }

    if (this.fullProjectionDirty) {
      this.projectNodes();
    }
    for (let i = 0; i < N; i++) {
      const sz = this.screenZ[i];
      if (sz < -1 || sz > 1) continue;
      const dx = this.screenX[i] - x;
      const dy = this.screenY[i] - y;
      const hitR = Math.max(this.screenR[i] + 6, 11);
      const d2 = dx * dx + dy * dy;
      if (d2 <= hitR * hitR) {
        if (sz < bestZ - 0.01 || (Math.abs(sz - bestZ) <= 0.01 && d2 < bestDistSq)) {
          best = i;
          bestZ = sz;
          bestDistSq = d2;
        }
      }
    }
    return best;
  }

  private renderWebGL(timeSec: number): void {
    const gl = this.gl!;
    const data = this.data!;
    if (!this.hasLayoutPositions) {
      gl.clearColor(0.035, 0.043, 0.075, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    const N = data.nodeCount;
    const E = data.edgeCount;
    const glDpr = this.glDpr;

    if (this.staticColorsDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.nodeColors, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgeColors, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeAlphaBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgeAlphas, gl.STATIC_DRAW);
      this.staticColorsDirty = false;
    }

    if (this.gpuBuffersDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodePosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.positions, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgePosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgePos, gl.DYNAMIC_DRAW);
      if (this.particleCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partSrcBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partSrc, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partDstBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partDst, gl.DYNAMIC_DRAW);
      }
      this.gpuBuffersDirty = false;
    }

    if (this.particlesDirty) {
      if (this.particleCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partSrcBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partSrc, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partDstBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partDst, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partPhaseBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partPhase, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partColorBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partColors, gl.DYNAMIC_DRAW);
      }
      this.particlesDirty = false;
    }

    if (this.highlightDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeHighlightBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.nodeHighlights, gl.DYNAMIC_DRAW);
      this.highlightDirty = false;
    }

    if (this.halosDirty) {
      if (this.haloVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.haloCenterBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.haloCenters.subarray(0, this.haloVertCount * 3), gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.haloCornerBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.haloCorners.subarray(0, this.haloVertCount * 2), gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.haloRadiusBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.haloRadii.subarray(0, this.haloVertCount), gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.haloColorBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.haloColors.subarray(0, this.haloVertCount * 3), gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.haloAlphaBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.haloAlphas.subarray(0, this.haloVertCount), gl.DYNAMIC_DRAW);
      }
      this.halosDirty = false;
    }

    gl.clearColor(0.035, 0.043, 0.075, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const pointScale = this.getNodePointScale();

    // 0. Draw soft luminous cluster nebula halos behind edges & nodes
    if (this.haloVertCount > 0 && this.haloProg && this.haloLocs) {
      const loc = this.haloLocs;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.haloProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uProjX, this.projMat[0]);
      gl.uniform1f(loc.uProjY, this.projMat[5]);
      gl.uniform1f(loc.uIs3D, this.is3D ? 1.0 : 0.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.haloCenterBuf);
      gl.enableVertexAttribArray(loc.aCenter);
      gl.vertexAttribPointer(loc.aCenter, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.haloCornerBuf);
      gl.enableVertexAttribArray(loc.aCorner);
      gl.vertexAttribPointer(loc.aCorner, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.haloRadiusBuf);
      gl.enableVertexAttribArray(loc.aRadius);
      gl.vertexAttribPointer(loc.aRadius, 1, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.haloColorBuf);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.haloAlphaBuf);
      gl.enableVertexAttribArray(loc.aAlpha);
      gl.vertexAttribPointer(loc.aAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.TRIANGLES, 0, this.haloVertCount);
      gl.disableVertexAttribArray(loc.aCenter);
      gl.disableVertexAttribArray(loc.aCorner);
      gl.disableVertexAttribArray(loc.aRadius);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aAlpha);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    // 1. Draw all edges in 1 draw call (dim softly behind spotlighted connections instead of hiding)
    if (E > 0 && this.edgeProg && this.edgeLocs) {
      const loc = this.edgeLocs;
      const dimEdges = this.spotlightIndex >= 0;
      gl.useProgram(this.edgeProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uColorScale, dimEdges ? SPOTLIGHT_DIM.edgeColorScale : 1.0);
      gl.uniform1f(loc.uAlphaScale, dimEdges ? SPOTLIGHT_DIM.edgeAlphaScale : 1.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgePosBuf);
      gl.enableVertexAttribArray(loc.aPos);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuf);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeAlphaBuf);
      gl.enableVertexAttribArray(loc.aAlpha);
      gl.vertexAttribPointer(loc.aAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.LINES, 0, E * 2);
      gl.disableVertexAttribArray(loc.aPos);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aAlpha);
    }

    // 2. Draw GPU directional flow particles in 1 draw call
    if (this.showParticles && this.particleCount > 0 && this.particleProg && this.partLocs) {
      const loc = this.partLocs;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.particleProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uTime, timeSec);
      gl.uniform1f(loc.uPixelRatio, glDpr);
      gl.uniform1f(loc.uIs3D, this.is3D ? 1.0 : 0.0);
      gl.uniform1f(loc.uPointScale, pointScale);
      gl.uniform1f(loc.uAlphaScale, this.spotlightIndex >= 0 ? 0.92 : 0.52);
      gl.uniform1f(loc.uSpeed, this.spotlightIndex >= 0 ? 0.34 : 0.20);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.partSrcBuf);
      gl.enableVertexAttribArray(loc.aSrc);
      gl.vertexAttribPointer(loc.aSrc, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.partDstBuf);
      gl.enableVertexAttribArray(loc.aDst);
      gl.vertexAttribPointer(loc.aDst, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPhaseBuf);
      gl.enableVertexAttribArray(loc.aPhase);
      gl.vertexAttribPointer(loc.aPhase, 1, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColorBuf);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, this.particleCount);
      gl.disableVertexAttribArray(loc.aSrc);
      gl.disableVertexAttribArray(loc.aDst);
      gl.disableVertexAttribArray(loc.aPhase);
      gl.disableVertexAttribArray(loc.aColor);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    // 3. Draw all luminous star-dot nodes in 1 draw call
    if (N > 0 && this.nodeProg && this.nodeLocs) {
      const loc = this.nodeLocs;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.nodeProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uPixelRatio, glDpr);
      gl.uniform1f(loc.uPointScale, pointScale);
      gl.uniform1f(loc.uIs3D, this.is3D ? 1.0 : 0.0);
      gl.uniform1f(
        loc.uMinPointSize,
        N > 200_000 ? 1.2 : N > 25_000 ? 1.4 : N > 10_000 ? 1.6 : 1.8
      );

      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodePosBuf);
      gl.enableVertexAttribArray(loc.aPos);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuf);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 4, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeSizeBuf);
      gl.enableVertexAttribArray(loc.aSize);
      gl.vertexAttribPointer(loc.aSize, 1, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeHighlightBuf);
      gl.enableVertexAttribArray(loc.aHighlight);
      gl.vertexAttribPointer(loc.aHighlight, 1, gl.FLOAT, false, 0, 0);

      if (this.nodeIndexType !== 0 && this.nodeIndexBuf) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.nodeIndexBuf);
        gl.drawElements(gl.POINTS, N, this.nodeIndexType, 0);
      } else {
        gl.drawArrays(gl.POINTS, 0, N);
      }
      gl.disableVertexAttribArray(loc.aPos);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aSize);
      gl.disableVertexAttribArray(loc.aHighlight);
    }

    // 4. Draw live Nostr mention curved arc trails + radiant comet heads
    if (this.cometTailVertCount > 0 && this.edgeProg && this.edgeLocs) {
      const loc = this.edgeLocs;
      const dimLive = this.spotlightIndex >= 0;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.edgeProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uColorScale, dimLive ? SPOTLIGHT_DIM.liveColorScale : 1.0);
      gl.uniform1f(loc.uAlphaScale, dimLive ? SPOTLIGHT_DIM.liveAlphaScale : 1.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometTailPosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometTailPos.subarray(0, this.cometTailVertCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aPos);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometTailColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometTailColors.subarray(0, this.cometTailVertCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometTailAlphaBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometTailAlphas.subarray(0, this.cometTailVertCount), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aAlpha);
      gl.vertexAttribPointer(loc.aAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.LINES, 0, this.cometTailVertCount);
      gl.disableVertexAttribArray(loc.aPos);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aAlpha);
    }

    if (this.cometHeadCount > 0 && this.cometProg && this.cometLocs) {
      const loc = this.cometLocs;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.cometProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uPixelRatio, glDpr);
      gl.uniform1f(loc.uAlphaScale, this.spotlightIndex >= 0 ? SPOTLIGHT_DIM.liveAlphaScale : 1.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometHeadPosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometHeadPos.subarray(0, this.cometHeadCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aPos);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometHeadColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometHeadColors.subarray(0, this.cometHeadCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cometHeadAlphaBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.cometHeadAlphas.subarray(0, this.cometHeadCount), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aAlpha);
      gl.vertexAttribPointer(loc.aAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, this.cometHeadCount);
      gl.disableVertexAttribArray(loc.aPos);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aAlpha);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    // 5. Draw live twinkling 4-point diamond stars + expanding shockwave rings
    if (this.twinkleCount > 0 && this.twinkleProg && this.twinkleLocs) {
      const loc = this.twinkleLocs;
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.twinkleProg);
      gl.uniformMatrix4fv(loc.uMVP, false, this.mvpMat);
      gl.uniform1f(loc.uPixelRatio, glDpr);
      gl.uniform1f(loc.uAlphaScale, this.spotlightIndex >= 0 ? SPOTLIGHT_DIM.liveAlphaScale : 1.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.twinklePosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.twinklePos.subarray(0, this.twinkleCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aPos);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.twinkleColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.twinkleColors.subarray(0, this.twinkleCount * 3), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aColor);
      gl.vertexAttribPointer(loc.aColor, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.twinkleAgeBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.twinkleAges.subarray(0, this.twinkleCount), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aAge);
      gl.vertexAttribPointer(loc.aAge, 1, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.twinkleScaleBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.twinkleScales.subarray(0, this.twinkleCount), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(loc.aScale);
      gl.vertexAttribPointer(loc.aScale, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, this.twinkleCount);
      gl.disableVertexAttribArray(loc.aPos);
      gl.disableVertexAttribArray(loc.aColor);
      gl.disableVertexAttribArray(loc.aAge);
      gl.disableVertexAttribArray(loc.aScale);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
  }

  private renderCanvas2DFallback(): void {
    const ctx = this.ctx2d;
    const data = this.data!;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.fillStyle = "#090b13";
    ctx.fillRect(0, 0, this.width, this.height);
    if (!this.hasLayoutPositions) {
      ctx.restore();
      return;
    }

    // Draw soft cluster glows in fallback mode
    if (this.colorMode === "clusters" && this.clusterInfos.length > 0) {
      let eligible = 0;
      for (const info of this.clusterInfos) {
        if (info.size >= 6) eligible++;
        if (eligible >= MAX_HALO_CLUSTERS) break;
      }
      const densityAtten = Math.min(1, Math.sqrt(10 / Math.max(10, eligible)));
      const alphaScale =
        0.14 * (this.spotlightIndex >= 0 ? SPOTLIGHT_DIM.haloAlphaScale : 1.0) * densityAtten;
      let drawn = 0;
      for (const info of this.clusterInfos) {
        if (info.size < 6) continue;
        if (drawn >= MAX_HALO_CLUSTERS) break;
        drawn++;
        const p = this.projectPoint(info.cx, info.cy, info.cz);
        if (!p || p[2] < -1 || p[2] > 1) continue;
        const screenRad = Math.max(
          35,
          Math.min(220, (info.radius * this.projMat[5] * this.height * 0.5) / Math.max(p[3], 1))
        );
        const [r, g, b] = info.colorRgb;
        const grad = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], screenRad);
        grad.addColorStop(0, `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${alphaScale})`);
        grad.addColorStop(1, "rgba(9,11,19,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(p[0], p[1], screenRad, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Draw edges (dim softly behind spotlighted connections instead of hiding)
    ctx.lineWidth = 0.85;
    const edgeDimScale = this.spotlightIndex >= 0 ? SPOTLIGHT_DIM.edgeAlphaScale : 1.0;
    const E = data.edgeCount;
    for (let e = 0; e < E; e++) {
      const u = data.edges[e * 2];
      const v = data.edges[e * 2 + 1];
      if (this.screenZ[u] > 1 || this.screenZ[v] > 1) continue;
      const a = this.edgeAlphas[e * 2] * edgeDimScale;
      if (a <= 0.002) continue;
      const o = e * 6;
      ctx.strokeStyle = `rgb(${Math.round(this.edgeColors[o] * 255)},${Math.round(
        this.edgeColors[o + 1] * 255
      )},${Math.round(this.edgeColors[o + 2] * 255)})`;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.moveTo(this.screenX[u], this.screenY[u]);
      ctx.lineTo(this.screenX[v], this.screenY[v]);
      ctx.stroke();
    }

    // Draw star-like nodes in Canvas2D fallback (using painter's order + distance brilliance)
    const N = data.nodeCount;
    const useClusters = this.colorMode === "clusters" && this.clusterIds.length === N && this.clusterCount > 1;
    const order = this.nodeDrawOrder.length === N ? this.nodeDrawOrder : null;
    for (let k = 0; k < N; k++) {
      const i = order ? order[k] : k;
      if (this.screenZ[i] > 1 || this.screenZ[i] < -1) continue;
      const hi = this.nodeHighlights[i];
      const bright = hi > 0.5 ? 1.0 : distanceBrilliance(data.distances[i], useClusters ? "clusters" : "distance");
      const alpha =
        hi < -0.5
          ? Math.max(0.10, 0.94 * bright * SPOTLIGHT_DIM.nodeFallbackAlphaScale)
          : 0.94 * bright;
      const r = this.screenR[i];
      ctx.globalAlpha = alpha * 0.55;
      ctx.fillStyle = this.nodeColorCss(i);
      ctx.beginPath();
      ctx.arc(this.screenX[i], this.screenY[i], r * 1.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = alpha * (0.25 + 0.75 * bright);
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.arc(this.screenX[i], this.screenY[i], Math.max(1.0, r * 0.58), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private renderOverlay(dtSec = 0.016, nowMs = performance.now()): void {
    const ctx = this.ctx2d;
    if (this.gl) {
      ctx.clearRect(0, 0, this.labelCanvas.width, this.labelCanvas.height);
    }
    if (!this.data || !this.hasLayoutPositions) return;

    const data = this.data;
    const N = data.nodeCount;
    const lerpK = 1 - Math.exp(-Math.min(dtSec, 0.08) * 14);
    let anyAvatarAnimating = false;

    if (this.removedGhosts.length > 0) {
      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      for (let i = 0; i < this.removedGhosts.length; i++) {
        const g = this.removedGhosts[i];
        const t = Math.min(1, Math.max(0, (nowMs - g.startMs) / g.durationMs));
        const p = this.projectPoint(g.x, g.y, g.z);
        if (!p || p[2] < -1 || p[2] > 1) continue;
        const alpha = (1 - t) * (1 - t) * 0.9;
        const radius = 3.5 + t * 14;
        ctx.strokeStyle = `rgba(255, 112, 163, ${alpha.toFixed(3)})`;
        ctx.lineWidth = Math.max(0.8, 2.2 * (1 - t));
        ctx.beginPath();
        ctx.arc(p[0], p[1], radius, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Collect currently active live twinkle & mention actors for smooth blooming avatars + fading pills
    interface LiveActorVisual {
      idx: number;
      alpha: number;
      css: string;
      glyph: string;
      isMention: boolean;
      startMs: number;
      eventContext?: LiveLabelEventRef;
    }
    const liveActors = new Map<number, LiveActorVisual>();
    if (this.spotlightIndex === -1 && this.activeTwinkles.length > 0) {
      for (let i = 0; i < this.activeTwinkles.length; i++) {
        const tw = this.activeTwinkles[i];
        const totalCalloutMs = Math.max(1200, tw.calloutUntilMs - tw.startMs);
        const elapsed = nowMs - tw.startMs;
        const remaining = tw.calloutUntilMs - nowMs;
        if (elapsed < 0 || remaining <= 0) continue;
        // Fast fade-in (260ms), hold bright while active or hovered, smooth fade-out over final 950ms
        let env = 1.0;
        if (tw.nodeIdx === this.hoveredIndex || tw.nodeIdx === this.hoveredLabelIndex) {
          env = 1.0;
        } else if (elapsed < 260) {
          env = elapsed / 260;
        } else if (remaining < Math.min(950, totalCalloutMs * 0.35)) {
          env = Math.max(0, remaining / Math.min(950, totalCalloutMs * 0.35));
        }
        const alpha = env * env * (3 - 2 * env);
        if (alpha < 0.03) continue;
        const css = `rgb(${Math.round(tw.r * 255)}, ${Math.round(tw.g * 255)}, ${Math.round(tw.b * 255)})`;
        const existing = liveActors.get(tw.nodeIdx);
        if (!existing || tw.startMs > existing.startMs) {
          liveActors.set(tw.nodeIdx, {
            idx: tw.nodeIdx,
            alpha,
            css,
            glyph: tw.glyph,
            isMention: tw.isMention,
            startMs: tw.startMs,
            eventContext: tw.eventContext,
          });
        }
      }
    }

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    this.drawnAvatars.length = 0;
    this.drawnLabelBoxes.length = 0;

    // 1. Round 2D avatars: compute candidates first so dimmed background avatars can render
    //    behind spotlight links while spotlighted & neighbor avatars render crisply on top.
    const avatarDrawnRadius = new Map<number, number>();
    type DrawnAvatarItem = {
      idx: number;
      img: CachedAvatarSprite;
      radius: number;
      alpha: number;
      z: number;
    };
    const dimmedAvatars: DrawnAvatarItem[] = [];
    const foregroundAvatars: DrawnAvatarItem[] = [];
    const isNodeInteracted = (idx: number) =>
      idx === this.hoveredIndex ||
      idx === this.hoveredLabelIndex ||
      idx === this.externalHoverIndex;

    const drawSpotlightLinks = () => {
      // Crisp directional styling for clicked/spotlighted node's real connections:
      // - Painter's order: incoming (amber) -> outgoing (cyan) -> mutual (bright emerald on top)
      // - Density-aware stroke width, alpha, and arrowheads so 5 links look bold & 180 links stay airy
      if (this.spotlightIndex < 0 || this.spotlightLinks.length === 0) return;
      const totalLinks = this.spotlightLinks.length;
      const density = Math.min(1, Math.max(0, (totalLinks - 12) / 140));
      const sparseMode = totalLinks <= 28;
      const useDash = totalLinks <= 32;

      const drawArrowHead = (tipX: number, tipY: number, dirX: number, dirY: number, headLen: number, headW: number) => {
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - dirX * headLen - dirY * headW, tipY - dirY * headLen + dirX * headW);
        ctx.lineTo(tipX - dirX * headLen + dirY * headW, tipY - dirY * headLen - dirX * headW);
        ctx.closePath();
        ctx.fill();
      };

      const drawPass = (targetDir: 1 | 2 | 3, maxPassArrows: number) => {
        let passArrows = 0;
        for (let k = 0; k < totalLinks; k++) {
          const link = this.spotlightLinks[k];
          if (link.dir !== targetDir) continue;
          const u = link.u;
          const v = link.v;
          if (this.screenZ[u] < -1 || this.screenZ[u] > 1 || this.screenZ[v] < -1 || this.screenZ[v] > 1) {
            continue;
          }
          const x1 = this.screenX[u];
          const y1 = this.screenY[u];
          const x2 = this.screenX[v];
          const y2 = this.screenY[v];
          const dx = x2 - x1;
          const dy = y2 - y1;
          const len = Math.hypot(dx, dy);
          if (len < 20) continue;
          const ux = dx / len;
          const uy = dy / len;
          const srcR = Math.max(this.screenR[u], this.showAvatars && data.pictures[u] ? 9 : 4);
          const dstR = Math.max(this.screenR[v], this.showAvatars && data.pictures[v] ? 9 : 4);
          const sx = x1 + ux * (srcR + 4);
          const sy = y1 + uy * (srcR + 4);
          const ex = x2 - ux * (dstR + 4);
          const ey = y2 - uy * (dstR + 4);
          const segLen = Math.hypot(ex - sx, ey - sy);
          if (segLen < 10) continue;

          if (targetDir === 1) {
            ctx.setLineDash([]);
            ctx.strokeStyle = EDGE_MUTUAL_CSS;
            ctx.lineWidth = 2.0 - density * 0.7;
            ctx.globalAlpha = 0.78 - density * 0.34;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();

            if (passArrows < maxPassArrows) {
              ctx.fillStyle = EDGE_MUTUAL_CSS;
              ctx.globalAlpha = sparseMode ? 0.96 : 0.72;
              const hLen = sparseMode ? 8.0 : 6.2;
              const hW = sparseMode ? 3.8 : 2.9;
              // Always draw arrow at the outer neighbor end; avoid piling 100 arrowheads on center star
              drawArrowHead(ex, ey, ux, uy, hLen, hW);
              if (sparseMode) {
                drawArrowHead(sx, sy, -ux, -uy, hLen, hW);
              }
              passArrows++;
            }
          } else {
            const oneWayCss = targetDir === 2 ? EDGE_OUTGOING_CSS : EDGE_INCOMING_CSS;
            ctx.setLineDash(useDash ? [6, 4] : []);
            ctx.strokeStyle = oneWayCss;
            ctx.lineWidth = (targetDir === 2 ? 1.25 : 1.2) - density * 0.45;
            ctx.globalAlpha = (targetDir === 2 ? 0.56 : 0.54) - density * 0.32;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.setLineDash([]);

            if (passArrows < maxPassArrows) {
              ctx.fillStyle = oneWayCss;
              ctx.globalAlpha = sparseMode ? 0.96 : 0.66;
              const hLen = sparseMode ? 8.4 : 6.0;
              const hW = sparseMode ? 4.0 : 2.8;
              if (sparseMode || targetDir === 2) {
                // Outgoing points to outer star (ex, ey); in sparse mode also draw incoming tip at center
                drawArrowHead(ex, ey, ux, uy, hLen, hW);
              } else {
                // In dense mode, mark incoming direction subtly near the outer follower star
                const tx = sx + ux * Math.min(18, segLen * 0.25);
                const ty = sy + uy * Math.min(18, segLen * 0.25);
                drawArrowHead(tx, ty, ux, uy, hLen, hW);
              }
              if (sparseMode && segLen > 84) {
                const mx = (sx + ex) * 0.5 + ux * 3;
                const my = (sy + ey) * 0.5 + uy * 3;
                ctx.globalAlpha = 0.78;
                drawArrowHead(mx, my, ux, uy, 6.2, 3.1);
              }
              passArrows++;
            }
          }
        }
      };

      // Draw order: incoming (underneath) -> outgoing (mid) -> mutual (brightest on top)
      drawPass(3, sparseMode ? totalLinks : 12);
      drawPass(2, sparseMode ? totalLinks : 16);
      drawPass(1, sparseMode ? totalLinks : 32);
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    };

    this.avatarCache.beginFrame();
    if (this.showAvatars) {
      const candidates: { idx: number; score: number; radius: number; fade: number; z: number }[] = [];
      const seen = new Set<number>();
      const zoomRatio = this.defaultDistance / Math.max(35, this.distance);

      const smoothstep = (edge0: number, edge1: number, x: number) => {
        const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
        return t * t * (3 - 2 * t);
      };

      const effectiveVisCount = N <= VIEWPORT_PREFETCH_SMALL_SCREEN_MAX ? N : this.lastViewportVisibleCount;
      const isSparseViewport = !this.is3D && effectiveVisCount > 0 && effectiveVisCount <= 180;
      const sparseFade = isSparseViewport ? smoothstep(190, 45, effectiveVisCount) : 0;

      const considerNode = (idx: number, forceFade: number, bonus: number) => {
        if (idx < 0 || idx >= N || seen.has(idx)) return;
        const pic = data.pictures[idx];
        if (!pic) return;
        const sz = this.screenZ[idx];
        if (sz < -1 || sz > 1) return;
        const sx = this.screenX[idx];
        const sy = this.screenY[idx];
        if (sx < -28 || sx > this.width + 28 || sy < -28 || sy > this.height + 28) return;

        const rawR = this.rawScreenR[idx];
        // Natural zoom cross-fade: preserve follower-sized stars at overview, cross-fade into avatars on zoom/approach
        const zoomFade = this.is3D
          ? smoothstep(3.8, 7.6, rawR)
          : Math.max(
              sparseFade * smoothstep(0.6, 1.5, rawR),
              smoothstep(1.18, 1.72, zoomRatio) *
                Math.max(
                  smoothstep(4.2, 7.6, rawR),
                  zoomRatio > 1.5 ? smoothstep(1.8, 4.2, rawR) * smoothstep(1.5, 2.4, zoomRatio) : 0,
                  zoomRatio > 2.4 ? smoothstep(0.75, 2.0, rawR) * smoothstep(2.4, 4.2, zoomRatio) : 0
                )
            );
        const fade = Math.max(forceFade, zoomFade);
        if (fade < 0.06) return;

        seen.add(idx);
        const isPriority =
          idx === this.hoveredIndex ||
          idx === this.hoveredLabelIndex ||
          idx === this.externalHoverIndex ||
          idx === this.spotlightIndex ||
          idx === this.selectedIndex;
        const isLiveBloom = liveActors.has(idx);
        const drawR = isPriority
          ? Math.max(14, Math.min(24, rawR * 1.7))
          : isLiveBloom
            ? Math.max(12.5, Math.min(22, rawR * 1.65))
            : Math.max(8.5, Math.min(22, rawR * 1.65));
        const score = bonus + fade * 80 + rawR * 6 + Math.log10(data.followerCounts[idx] + 1) * 3;
        candidates.push({ idx, score, radius: drawR, fade, z: sz });
      };

      // Do not pop open hidden avatars merely on star hover; show avatars via zoom, selection, spotlight, live twinkles, or external UI hover
      if (this.externalHoverIndex >= 0) {
        considerNode(this.externalHoverIndex, 1.0, 990);
      }
      if (this.spotlightIndex >= 0) {
        considerNode(this.spotlightIndex, 1.0, 950);
        for (const nb of this.spotlightNeighbors) {
          if (nb === this.spotlightIndex) continue;
          const dir = this.spotlightNeighborDir.get(nb);
          const priority = dir === 1 ? 340 : dir === 2 ? 260 : 200;
          considerNode(nb, 0.92, priority);
        }
      } else {
        if (this.selectedIndex >= 0) {
          considerNode(this.selectedIndex, 1.0, 920);
        }
        if (liveActors.size > 0) {
          // Always keep hovered live actor's avatar blooming even if >16 newer events arrive
          if (this.hoveredLabelIndex >= 0) {
            const hoveredLa = liveActors.get(this.hoveredLabelIndex);
            if (hoveredLa) considerNode(hoveredLa.idx, 1.0, 960);
          }
          if (this.hoveredIndex >= 0 && this.hoveredIndex !== this.hoveredLabelIndex) {
            const hoveredLa = liveActors.get(this.hoveredIndex);
            if (hoveredLa) considerNode(hoveredLa.idx, 1.0, 960);
          }
          const sortedLive = Array.from(liveActors.values()).sort((a, b) => b.startMs - a.startMs);
          for (let i = 0; i < sortedLive.length && i < 16; i++) {
            const la = sortedLive[i];
            considerNode(la.idx, la.alpha * 0.96, (la.isMention ? 460 : 340) - i * 4);
          }
        }
      }
      considerNode(data.rootIndex, zoomRatio > 1.2 ? smoothstep(1.2, 1.75, zoomRatio) : 0, 500);

      // Keep currently visible on-screen avatars locked in while zooming closer instead of
      // dropping them for newly-eligible neighbors or restarting their fade-in.
      if (this.avatarAnim.size > 0) {
        for (const [idx, state] of this.avatarAnim) {
          if (state.alpha < 0.12) continue;
          considerNode(idx, 0, 85);
        }
      }

      // Zoomed-in hubs & nearby stars fade smoothly from stars into round 2D avatars (also while flying inside 3D!)
      if (zoomRatio > 1.15 || isSparseViewport || this.is3D || this.spotlightIndex >= 0) {
        const minZoomRawR = isSparseViewport || zoomRatio > 2.4 ? 0.75 : zoomRatio > 1.5 ? 1.4 : 1.8;
        const pos = this.positions;
        const aspect = this.width / Math.max(1, this.height);
        const halfH = this.distance * 0.52;
        const halfW = halfH * aspect;
        const padWorld = (28 / Math.max(1, this.height)) * (halfH * 2);
        const minWX = this.targetX - halfW - padWorld;
        const maxWX = this.targetX + halfW + padWorld;
        const minWY = this.targetY - halfH - padWorld;
        const maxWY = this.targetY + halfH + padWorld;

        if (this.liveAddedPictureNodes.length > 0) {
          const hw = this.width * 0.5;
          const hh = this.height * 0.5;
          const nodeScale = this.getNodePointScale();
          for (let i = 0; i < this.liveAddedPictureNodes.length; i++) {
            const idx = this.liveAddedPictureNodes[i];
            if (!this.is3D && pos.length >= N * 3) {
              const o = idx * 3;
              if (pos[o] < minWX || pos[o] > maxWX || pos[o + 1] < minWY || pos[o + 1] > maxWY) {
                continue;
              }
            }
            if (N > 15_000) {
              this.projectSingleNode(idx, hw, hh, nodeScale);
            }
            if (!this.is3D && this.rawScreenR[idx] < minZoomRawR) continue;
            if (this.is3D && this.rawScreenR[idx] < 3.8) continue;
            considerNode(idx, 0, 55);
          }
        }
        for (let i = 0; i < this.topAvatarIndices.length; i++) {
          const idx = this.topAvatarIndices[i];
          considerNode(idx, 0, 100 - i * 0.4);
        }
        if (N <= 15_000) {
          const pics = this.pictureNodeIndices;
          for (let k = 0; k < pics.length; k++) {
            const i = pics[k];
            if (!this.is3D && this.rawScreenR[i] < minZoomRawR) continue;
            if (this.is3D && this.rawScreenR[i] < 3.8) continue;
            considerNode(i, 0, 30);
            if (candidates.length >= 1_200) break;
          }
        } else if (pos.length >= N * 3) {
          // Query spatial grid cells fairly across the ENTIRE visible viewport (center-outward in 2D,
          // near-depth-first in 3D) with no premature bottom-row cutoff so zooming closer enriches
          // avatars evenly without ever wiping visible stars in other regions of the screen.
          this.ensureSpatialIndex();
          const hw = this.width * 0.5;
          const hh = this.height * 0.5;
          const nodeScale = this.getNodePointScale();
          const picOffsets = this.spatialPicOffsets;
          const picNodes = this.spatialPicNodes;
          const dim = this.spatialDim;
          const dimMinus1 = dim - 1;
          const scanCap = 1_000;
          const rawCap = 16_000;
          let scanned = 0;
          let rawVisited = 0;

          if (!this.is3D) {
            if (zoomRatio > 1.2 || isSparseViewport) {
              const gx0 = Math.max(0, Math.min(dimMinus1, Math.floor((minWX - this.spatialMinX) * this.spatialInvW)));
              const gx1 = Math.max(0, Math.min(dimMinus1, Math.floor((maxWX - this.spatialMinX) * this.spatialInvW)));
              const gy0 = Math.max(0, Math.min(dimMinus1, Math.floor((minWY - this.spatialMinY) * this.spatialInvH)));
              const gy1 = Math.max(0, Math.min(dimMinus1, Math.floor((maxWY - this.spatialMinY) * this.spatialInvH)));

              const visCells: { cell: number; distSq: number }[] = [];
              let totalInCells = 0;
              for (let gy = gy0; gy <= gy1; gy++) {
                const row = gy * dim;
                const ccy = this.spatialMinY + (gy + 0.5) * this.spatialCellH;
                const dy = ccy - this.targetY;
                for (let gx = gx0; gx <= gx1; gx++) {
                  const c = row + gx;
                  const count = picOffsets[c + 1] - picOffsets[c];
                  if (count <= 0) continue;
                  const ccx = this.spatialMinX + (gx + 0.5) * this.spatialCellW;
                  const dx = ccx - this.targetX;
                  visCells.push({ cell: c, distSq: dx * dx + dy * dy });
                  totalInCells += count;
                }
              }
              if (visCells.length > 1) {
                visCells.sort((a, b) => a.distSq - b.distSq);
              }
              const perCellCap =
                totalInCells <= scanCap
                  ? scanCap
                  : Math.max(24, Math.ceil(scanCap / Math.max(1, visCells.length)));

              for (let ci = 0; ci < visCells.length && scanned < scanCap && rawVisited < rawCap; ci++) {
                const c = visCells[ci].cell;
                const start = picOffsets[c];
                const end = picOffsets[c + 1];
                let cellAccepted = 0;
                for (
                  let k = start;
                  k < end && cellAccepted < perCellCap && scanned < scanCap && rawVisited < rawCap;
                  k++
                ) {
                  const idx = picNodes[k];
                  rawVisited++;
                  const o = idx * 3;
                  if (pos[o] < minWX || pos[o] > maxWX || pos[o + 1] < minWY || pos[o + 1] > maxWY) {
                    continue;
                  }
                  scanned++;
                  if (seen.has(idx)) continue;
                  this.projectSingleNode(idx, hw, hh, nodeScale);
                  if (this.rawScreenR[idx] < minZoomRawR) continue;
                  cellAccepted++;
                  considerNode(idx, 0, 30);
                }
              }
            }
          } else {
            // 3D: sort close frustum cells nearest-first so approaching stars always bloom smoothly
            const maxAvatarDepth = (this.maxNodeSize * nodeScale) / (3.8 * 2);
            const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
            const frustumTan = tanHalfFov * Math.hypot(aspect, 1);
            const { fx, fy, fz } = this.getCameraBasis();
            const cellR = this.spatialCellRadius;
            const dimSq = dim * dim;
            const picCells = this.spatialPicNonEmptyCells;
            const frustumCells: { cell: number; nearDepth: number; depth: number }[] = [];
            let totalInCells = 0;
            for (let ci = 0; ci < picCells.length; ci++) {
              const c = picCells[ci];
              const gz = Math.floor(c / dimSq);
              const rem = c - gz * dimSq;
              const gy = Math.floor(rem / dim);
              const gx = rem - gy * dim;
              const ccx = this.spatialMinX + (gx + 0.5) * this.spatialCellW;
              const ccy = this.spatialMinY + (gy + 0.5) * this.spatialCellH;
              const ccz = this.spatialMinZ + (gz + 0.5) * this.spatialCellD;
              const vx = ccx - this.camX;
              const vy = ccy - this.camY;
              const vz = ccz - this.camZ;
              const t = vx * fx + vy * fy + vz * fz;
              if (t < -cellR || t - cellR > maxAvatarDepth) continue;
              const perpSq = vx * vx + vy * vy + vz * vz - t * t;
              const coneR = Math.max(0, t) * frustumTan + cellR;
              if (perpSq > coneR * coneR) continue;
              frustumCells.push({ cell: c, nearDepth: Math.max(0, t - cellR), depth: t });
              totalInCells += picOffsets[c + 1] - picOffsets[c];
            }
            if (frustumCells.length > 1) {
              frustumCells.sort((a, b) => a.nearDepth - b.nearDepth || a.depth - b.depth);
            }
            const perCellCap =
              totalInCells <= scanCap
                ? scanCap
                : Math.max(24, Math.ceil(scanCap / Math.max(1, frustumCells.length)));
            for (let ci = 0; ci < frustumCells.length && scanned < scanCap && rawVisited < rawCap; ci++) {
              const c = frustumCells[ci].cell;
              const start = picOffsets[c];
              const end = picOffsets[c + 1];
              let cellAccepted = 0;
              for (
                let k = start;
                k < end && cellAccepted < perCellCap && scanned < scanCap && rawVisited < rawCap;
                k++
              ) {
                const idx = picNodes[k];
                rawVisited++;
                if (seen.has(idx)) continue;
                this.projectSingleNode(idx, hw, hh, nodeScale);
                if (this.rawScreenR[idx] < 3.8) continue;
                scanned++;
                cellAccepted++;
                considerNode(idx, 0, 30);
              }
            }
          }
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      const maxAvatars = this.width < 640 ? 48 : 80;
      const targetMap = new Map<
        number,
        { img: CachedAvatarSprite; radius: number; alpha: number; z: number }
      >();

      let activeSlots = 0;
      let cursor = 0;
      for (; cursor < candidates.length && activeSlots < maxAvatars; cursor++) {
        const c = candidates[cursor];
        const picUrl = data.pictures[c.idx]!;
        if (this.avatarCache.isFailed(picUrl)) continue;
        activeSlots++;
        const img = this.avatarCache.getOrLoad(picUrl, c.score);
        if (img) {
          const dimmed = this.nodeHighlights[c.idx] < -0.5 && !isNodeInteracted(c.idx);
          targetMap.set(c.idx, {
            img,
            radius: c.radius,
            alpha: (dimmed ? SPOTLIGHT_DIM.avatarAlphaScale : 1.0) * c.fade,
            z: c.z,
          });
        }
      }
      // Never evict an already-visible avatar while a higher-ranked replacement is still downloading.
      if (targetMap.size < maxAvatars && this.avatarAnim.size > 0) {
        for (; cursor < candidates.length && targetMap.size < maxAvatars; cursor++) {
          const c = candidates[cursor];
          const prevAnim = this.avatarAnim.get(c.idx);
          if (!prevAnim || prevAnim.alpha < 0.12) continue;
          const dimmed = this.nodeHighlights[c.idx] < -0.5 && !isNodeInteracted(c.idx);
          targetMap.set(c.idx, {
            img: prevAnim.img,
            radius: c.radius,
            alpha: (dimmed ? SPOTLIGHT_DIM.avatarAlphaScale : 1.0) * c.fade,
            z: c.z,
          });
        }
      }

      // Smoothly transition avatar radius & opacity on zoom, hover, click, and initial decode
      const toDraw: DrawnAvatarItem[] = [];

      for (const [idx, tgt] of targetMap) {
        let state = this.avatarAnim.get(idx);
        if (!state) {
          state = { r: Math.max(3, Math.min(tgt.radius, this.screenR[idx])), alpha: 0, img: tgt.img };
          this.avatarAnim.set(idx, state);
        } else {
          state.img = tgt.img;
        }
        state.r += (tgt.radius - state.r) * lerpK;
        state.alpha += (tgt.alpha - state.alpha) * lerpK;
        if (Math.abs(tgt.radius - state.r) > 0.12 || Math.abs(tgt.alpha - state.alpha) > 0.012) {
          anyAvatarAnimating = true;
        } else {
          state.r = tgt.radius;
          state.alpha = tgt.alpha;
        }
        if (state.alpha > 0.02) {
          toDraw.push({ idx, img: state.img, radius: state.r, alpha: state.alpha, z: tgt.z });
        }
      }

      // Smoothly shrink & fade out avatars that are no longer active/zoomed-in
      for (const [idx, state] of this.avatarAnim) {
        if (targetMap.has(idx)) continue;
        const shrinkR = Math.max(2.5, this.screenR[idx]);
        state.r += (shrinkR - state.r) * lerpK;
        state.alpha += (0 - state.alpha) * lerpK;
        if (state.alpha <= 0.02 || idx >= N || this.screenZ[idx] < -1 || this.screenZ[idx] > 1) {
          this.avatarAnim.delete(idx);
        } else {
          anyAvatarAnimating = true;
          toDraw.push({ idx, img: state.img, radius: state.r, alpha: state.alpha, z: this.screenZ[idx] });
        }
      }

      // Draw farthest-to-nearest (or smallest-to-largest in 2D) with root/selected/spotlight/hovered on top
      const avatarLayer = (idx: number): number =>
        idx === this.hoveredIndex
          ? 4
          : idx === this.spotlightIndex
            ? 3
            : idx === this.selectedIndex
              ? 2
              : idx === data.rootIndex
                ? 1
                : 0;
      toDraw.sort((a, b) => {
        const la = avatarLayer(a.idx);
        const lb = avatarLayer(b.idx);
        if (la !== lb) return la - lb;
        return this.is3D ? b.z - a.z : a.radius - b.radius;
      });
      for (let i = 0; i < toDraw.length; i++) {
        const item = toDraw[i];
        avatarDrawnRadius.set(item.idx, item.radius);
        if (
          this.spotlightIndex >= 0 &&
          this.nodeHighlights[item.idx] < -0.5 &&
          !isNodeInteracted(item.idx)
        ) {
          dimmedAvatars.push(item);
        } else {
          foregroundAvatars.push(item);
        }
      }
    } else if (this.avatarAnim.size > 0) {
      this.avatarAnim.clear();
    }
    this.animatingAvatars = anyAvatarAnimating;

    const paintAvatars = (list: DrawnAvatarItem[]) => {
      for (let i = 0; i < list.length; i++) {
        const { idx, img, radius, alpha } = list[i];
        const sx = this.screenX[idx];
        const sy = this.screenY[idx];
        const isHovered = idx === this.hoveredIndex;
        const isSpotlight = idx === this.spotlightIndex;
        const isActiveUser = idx === this.selectedIndex;
        const isRoot = idx === data.rootIndex;
        const isGlowing = isSpotlight || isHovered || isActiveUser || isRoot;
        const dimmed = this.nodeHighlights[idx] < -0.5 && !isNodeInteracted(idx);
        const [cr, cg, cb] = this.nodeColorRgb(idx);
        const r255 = Math.round(cr * 255);
        const g255 = Math.round(cg * 255);
        const b255 = Math.round(cb * 255);

        ctx.save();
        ctx.globalAlpha = alpha;

        // Soft starlike corona behind every avatar; radiant white-core glow + star glint on active/hovered/spotlighted
        if (!dimmed) {
          if (isGlowing) {
            const glowR = radius * 2.55;
            const grad = ctx.createRadialGradient(sx, sy, radius * 0.6, sx, sy, glowR);
            if (isSpotlight || isHovered) {
              grad.addColorStop(0, "rgba(255, 255, 255, 0.72)");
              grad.addColorStop(0.38, `rgba(${r255}, ${g255}, ${b255}, 0.48)`);
              grad.addColorStop(1, `rgba(${r255}, ${g255}, ${b255}, 0)`);
            } else {
              grad.addColorStop(0, `rgba(${r255}, ${g255}, ${b255}, 0.56)`);
              grad.addColorStop(0.5, `rgba(${r255}, ${g255}, ${b255}, 0.24)`);
              grad.addColorStop(1, `rgba(${r255}, ${g255}, ${b255}, 0)`);
            }
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
            ctx.fill();

            // Delicate 4-point star flare on the spotlighted / hovered / active avatar
            if (isSpotlight || isHovered || isActiveUser) {
              const flareLen = radius * (isSpotlight ? 2.8 : 2.2);
              const flareW = Math.max(1.2, radius * 0.14);
              const hGrad = ctx.createLinearGradient(sx - flareLen, sy, sx + flareLen, sy);
              hGrad.addColorStop(0, "rgba(255,255,255,0)");
              hGrad.addColorStop(0.5, "rgba(255,255,255,0.55)");
              hGrad.addColorStop(1, "rgba(255,255,255,0)");
              ctx.fillStyle = hGrad;
              ctx.fillRect(sx - flareLen, sy - flareW * 0.5, flareLen * 2, flareW);

              const vGrad = ctx.createLinearGradient(sx, sy - flareLen, sx, sy + flareLen);
              vGrad.addColorStop(0, "rgba(255,255,255,0)");
              vGrad.addColorStop(0.5, "rgba(255,255,255,0.55)");
              vGrad.addColorStop(1, "rgba(255,255,255,0)");
              ctx.fillStyle = vGrad;
              ctx.fillRect(sx - flareW * 0.5, sy - flareLen, flareW, flareLen * 2);
            }
          } else {
            // Lightweight translucent corona disc avoids per-frame radial gradient allocations across 60+ ambient avatars
            ctx.fillStyle = `rgba(${r255}, ${g255}, ${b255}, 0.16)`;
            ctx.beginPath();
            ctx.arc(sx, sy, radius * 1.38, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // Pre-baked circular canvas sprites skip per-frame backing fill + ctx.clip() stencil overhead
        const isBakedCircle =
          typeof HTMLCanvasElement !== "undefined" && img instanceof HTMLCanvasElement;
        if (isBakedCircle) {
          ctx.drawImage(img, sx - radius, sy - radius, radius * 2, radius * 2);
        } else {
          // Clean circular backing disc
          ctx.beginPath();
          ctx.arc(sx, sy, radius, 0, Math.PI * 2);
          ctx.fillStyle = "#090b13";
          ctx.fill();

          // Circular clipped 2D avatar
          ctx.save();
          ctx.beginPath();
          ctx.arc(sx, sy, Math.max(1, radius - 0.7), 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(img, sx - radius, sy - radius, radius * 2, radius * 2);
          ctx.restore();
        }

        // Subtle cluster/distance colored ring preserving cluster identity (or event-colored ring for blooming live avatars).
        // For the root in clusters mode, render proportional community arcs so its primary community & cross-community mix read at a glance.
        const liveVis = liveActors.get(idx);
        const showRootCommunityRing =
          isRoot &&
          this.colorMode === "clusters" &&
          this.clusterCount > 1 &&
          !(isSpotlight || isHovered || isActiveUser || liveVis);
        if (showRootCommunityRing) {
          this.drawRootCommunityRing(ctx, sx, sy, radius, 2.5);
        } else {
          ctx.beginPath();
          ctx.arc(sx, sy, radius, 0, Math.PI * 2);
          ctx.strokeStyle =
            isSpotlight || isHovered || isActiveUser
              ? "#ffffff"
              : liveVis
                ? liveVis.css
                : isRoot
                  ? DISTANCE_PALETTE_CSS[0]
                  : this.nodeColorCss(idx);
          ctx.lineWidth = isSpotlight
            ? 2.4
            : isActiveUser
              ? 2.2
              : liveVis
                ? 2.0
                : isHovered
                  ? 2.0
                  : isRoot
                    ? 2.1
                    : 1.4;
          ctx.stroke();
        }

        ctx.restore();
        if (alpha > 0.12) {
          this.drawnAvatars.push({
            x: sx,
            y: sy,
            r: radius,
            idx,
            eventContext: liveVis?.eventContext,
          });
        }
      }
    };

    // Draw dimmed background avatars behind spotlight links so active links glide cleanly over them
    if (dimmedAvatars.length > 0) {
      paintAvatars(dimmedAvatars);
    }

    // Reserve label placements when labels are enabled so dimmed background labels can paint behind
    // spotlight links while foreground spotlight & neighbor labels paint on top of links & avatars.
    const foregroundLabelPaints: Array<() => void> = [];
    let deferredHoveredPaint: (() => void) | null = null;
    const drawnLabelIndices = new Set<number>();

    const REGULAR_LABEL_FONT = "600 11px ui-sans-serif, system-ui, -apple-system, sans-serif";
    const PLACEHOLDER_LABEL_FONT = "italic 500 11px ui-sans-serif, system-ui, -apple-system, sans-serif";
    const DIST_BADGE_FONT = "700 9.5px ui-sans-serif, system-ui, -apple-system, sans-serif";

    const getNodeDistanceIndicator = (idx: number): SocialDistanceIndicator => {
      const rawDist = data.distances[idx];
      return getSocialDistanceIndicator(
        rawDist >= 255 ? 1000 : rawDist,
        data.mutualFriendCounts[idx] ?? 0
      );
    };

    const measureDistanceIndicator = (ind: SocialDistanceIndicator): number => {
      if (ind.kind === "checkmark") return 13;
      if (ind.kind === "number") {
        const wKey = `d:${ind.label}`;
        let tw = this.labelWidthCache.get(wKey);
        if (tw === undefined) {
          ctx.font = DIST_BADGE_FONT;
          tw = ctx.measureText(ind.label).width;
          if (this.labelWidthCache.size > 1024) this.labelWidthCache.clear();
          this.labelWidthCache.set(wKey, tw);
        }
        return Math.ceil(tw + 15);
      }
      return 0;
    };

    const drawDistanceIndicator = (x: number, centerY: number, ind: SocialDistanceIndicator): void => {
      if (ind.kind === "checkmark") {
        const r = 6.2;
        const cx = x + r;
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, centerY, r, 0, Math.PI * 2);
        ctx.fillStyle = ind.color;
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(cx - 2.7, centerY + 0.15);
        ctx.lineTo(cx - 0.75, centerY + 2.15);
        ctx.lineTo(cx + 2.9, centerY - 2.05);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.65;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.stroke();
        ctx.restore();
      } else if (ind.kind === "number") {
        const badgeW = measureDistanceIndicator(ind);
        const badgeH = 14;
        const by = centerY - badgeH * 0.5;
        ctx.save();
        ctx.fillStyle = "rgba(30, 41, 59, 0.92)";
        ctx.strokeStyle = "rgba(148, 163, 184, 0.32)";
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.roundRect(x, by, badgeW, badgeH, badgeH * 0.5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = DISTANCE_PALETTE_CSS[Math.min(ind.distance, DISTANCE_PALETTE_CSS.length - 1)];
        ctx.beginPath();
        ctx.arc(x + 6, centerY, 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = DIST_BADGE_FONT;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(241, 245, 249, 0.95)";
        ctx.fillText(ind.label, x + 10.5, centerY + 0.5);
        ctx.restore();
      }
    };

    if (this.showLabels) {
      const placed: [number, number, number, number][] = [];
      ctx.font = REGULAR_LABEL_FONT;
      ctx.textBaseline = "middle";

      const tryDrawLabel = (
        idx: number,
        priority: boolean,
        liveOverlay?: {
          alpha: number;
          css: string;
          glyph: string;
          eventContext?: LiveLabelEventRef;
        },
        pinnedMeta?: {
          side: 0 | 1 | 2 | 3;
          anchorR: number;
          showMiniAvatar: boolean;
        },
        deferPaint = false,
        repOpts?: {
          tryAllSides?: boolean;
          clusterAccent?: boolean;
          dimmed?: boolean;
        }
      ): boolean => {
        if (idx < 0 || idx >= N || drawnLabelIndices.has(idx)) return false;
        const sz = this.screenZ[idx];
        if (sz < -1 || sz > 1) return false;
        const sx = this.screenX[idx];
        const sy = this.screenY[idx];
        if (pinnedMeta) {
          if (sx < -80 || sx > this.width + 80 || sy < -40 || sy > this.height + 40) return false;
        } else if (sx < 16 || sx > this.width - 16 || sy < 16 || sy > this.height - 16) {
          return false;
        }

        const isPlaceholder = !hasRealDisplayName(data.names[idx], data.nip05s[idx]);
        const rawLabel = formatDisplayName(data.names[idx], data.pubKeys[idx], data.nip05s[idx]);
        const label = truncateCodePoints(rawLabel, 22);
        const labelFont = isPlaceholder ? PLACEHOLDER_LABEL_FONT : REGULAR_LABEL_FONT;
        const widthKey = isPlaceholder ? `i:${label}` : label;
        let textW = this.labelWidthCache.get(widthKey);
        if (textW === undefined) {
          ctx.font = labelFont;
          textW = ctx.measureText(label).width;
          if (this.labelWidthCache.size > 1024) this.labelWidthCache.clear();
          this.labelWidthCache.set(widthKey, textW);
        }

        const drawnR = avatarDrawnRadius.get(idx) ?? 0;
        const pic = data.pictures[idx];
        // Show explicit relation badge (↔ mutual, → one-way following, ← one-way follower) on spotlight neighbor pills
        const rel =
          this.spotlightIndex >= 0 && idx !== this.spotlightIndex
            ? this.spotlightNeighborDir.get(idx)
            : undefined;
        const relGlyph = rel === 1 ? "↔" : rel === 2 ? "→" : rel === 3 ? "←" : liveOverlay?.glyph || "";
        const relColor =
          rel === 1
            ? EDGE_MUTUAL_CSS
            : rel === 2
              ? EDGE_OUTGOING_CSS
              : rel === 3
                ? EDGE_INCOMING_CSS
                : liveOverlay?.css || "";
        const relSpace = relGlyph ? 14 : 0;

        // Show a crisp small circular avatar inside the name pill unless a round avatar is already drawn beside it.
        // Lock mini-avatar + anchor radius while hovered so hovering never changes pill width or jumps it under the cursor.
        const showMiniAvatar = pinnedMeta
          ? pinnedMeta.showMiniAvatar
          : this.showAvatars && (Boolean(pic) || Boolean(liveOverlay)) && drawnR < 5.5;
        const miniImg = showMiniAvatar && pic ? this.avatarCache.getOrLoad(pic, priority ? 880 : 220) : null;

        const anchorR = pinnedMeta ? pinnedMeta.anchorR : drawnR > 0 ? drawnR : this.screenR[idx];
        const isLabelHoveredNow =
          idx === this.hoveredIndex ||
          idx === this.hoveredLabelIndex ||
          idx === this.externalHoverIndex;
        const hoverIndicator = isLabelHoveredNow ? getNodeDistanceIndicator(idx) : { kind: "none" as const };
        const hoverIndicatorW = measureDistanceIndicator(hoverIndicator);
        const hoverIndicatorSpace = hoverIndicatorW > 0 ? 5 + hoverIndicatorW : 0;
        const boxH = showMiniAvatar ? 22 : 19;
        const pillRadius = boxH * 0.5;
        const padLeft = (showMiniAvatar ? 23 : 7) + relSpace;
        const padRight = 8;
        const boxW = padLeft + textW + hoverIndicatorSpace + padRight;

        const overlapsPlaced = (cx: number, cy: number): boolean => {
          for (let i = 0; i < placed.length; i++) {
            const [px, py, pw, ph] = placed[i];
            if (cx < px + pw + 4 && cx + boxW + 4 > px && cy < py + ph + 3 && cy + boxH + 3 > py) {
              return true;
            }
          }
          return false;
        };

        const minY = !priority && !liveOverlay ? 62 : 8;
        const clampX = (v: number) => Math.max(8, Math.min(this.width - boxW - 8, v));
        const clampY = (v: number) => Math.max(minY, Math.min(this.height - boxH - 8, v));

        const rightX = clampX(sx + anchorR + 5);
        const midY = clampY(sy - boxH * 0.5);
        const sidePositions: [number, number][] = [
          [rightX, midY],
          [clampX(sx - anchorR - 5 - boxW), midY],
          [clampX(sx - boxW * 0.5), clampY(sy - anchorR - boxH - 5)],
          [clampX(sx - boxW * 0.5), clampY(sy + anchorR + 5)],
        ];
        let chosenSide: 0 | 1 | 2 | 3 = 0;
        let boxX = rightX;
        let boxY = midY;

        if (pinnedMeta) {
          chosenSide = pinnedMeta.side;
          [boxX, boxY] = sidePositions[chosenSide];
        } else if (!priority) {
          const preferRight = sx + anchorR + 5 + boxW <= this.width - 8;
          const candidateSides: (0 | 1 | 2 | 3)[] =
            liveOverlay || repOpts?.tryAllSides
              ? preferRight
                ? [0, 1, 2, 3]
                : [1, 0, 2, 3]
              : [preferRight ? 0 : 1];
          let found = false;
          for (let c = 0; c < candidateSides.length; c++) {
            const s = candidateSides[c];
            const [cx, cy] = sidePositions[s];
            if (!overlapsPlaced(cx, cy)) {
              boxX = cx;
              boxY = cy;
              chosenSide = s;
              found = true;
              break;
            }
          }
          if (!found) return false;
        } else if (sx + anchorR + 5 + boxW > this.width - 8) {
          chosenSide = 1;
          [boxX, boxY] = sidePositions[1];
        }

        const ly = boxY + boxH * 0.5;
        placed.push([boxX, boxY, boxW, boxH]);
        drawnLabelIndices.add(idx);
        const boxEntry = {
          x: boxX,
          y: boxY,
          w: boxW,
          h: boxH,
          idx,
          side: chosenSide,
          anchorR,
          showMiniAvatar,
          liveOverlay: liveOverlay
            ? {
                css: liveOverlay.css,
                glyph: liveOverlay.glyph,
                eventContext: liveOverlay.eventContext,
              }
            : undefined,
        };

        const paintLabel = () => {
          this.drawnLabelBoxes.push(boxEntry);
          const isLabelHovered =
            idx === this.hoveredIndex ||
            idx === this.hoveredLabelIndex ||
            idx === this.externalHoverIndex;
          const isSelectedPill = idx === this.selectedIndex && this.spotlightIndex === -1;
          const accentColor = relColor || this.nodeColorCss(idx);

          ctx.save();
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          if (liveOverlay && !isLabelHovered) {
            ctx.globalAlpha = Math.max(0.08, liveOverlay.alpha * 0.94);
          } else if (repOpts?.dimmed && !isLabelHovered) {
            ctx.globalAlpha = SPOTLIGHT_DIM.labelAlphaScale;
          }

          ctx.fillStyle = isLabelHovered
            ? "rgba(24, 34, 64, 0.96)"
            : isSelectedPill
              ? "rgba(18, 26, 50, 0.95)"
              : priority
                ? "rgba(13, 18, 34, 0.90)"
                : liveOverlay
                  ? "rgba(10, 15, 29, 0.86)"
                  : "rgba(10, 14, 26, 0.78)";
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, boxW, boxH, pillRadius);
          ctx.fill();

          if (isLabelHovered || isSelectedPill) {
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 1.4;
            ctx.stroke();
          } else if (priority || relColor) {
            ctx.strokeStyle = accentColor;
            ctx.lineWidth = rel === 1 ? 1.25 : 1.05;
            ctx.stroke();
          } else if (repOpts?.clusterAccent && this.colorMode === "clusters") {
            const [cr, cg, cb] = colorForClusterRgb(this.clusterIds[idx] ?? 0);
            ctx.strokeStyle = `rgba(${Math.round(cr * 255)}, ${Math.round(cg * 255)}, ${Math.round(cb * 255)}, 0.48)`;
            ctx.lineWidth = 0.9;
            ctx.stroke();
          } else {
            ctx.strokeStyle = isPlaceholder ? "rgba(148, 163, 184, 0.16)" : "rgba(148, 163, 184, 0.24)";
            ctx.lineWidth = 0.85;
            ctx.stroke();
          }

          if (showMiniAvatar) {
            const avR = 7.5;
            const avX = boxX + 11;
            const avY = ly;
            const drawMiniRing =
              idx === data.rootIndex &&
              this.colorMode === "clusters" &&
              this.clusterCount > 1 &&
              !isLabelHovered &&
              !relColor;
            if (miniImg) {
              const isBakedMini =
                typeof HTMLCanvasElement !== "undefined" && miniImg instanceof HTMLCanvasElement;
              if (isBakedMini) {
                ctx.drawImage(miniImg, avX - avR, avY - avR, avR * 2, avR * 2);
              } else {
                ctx.save();
                ctx.beginPath();
                ctx.arc(avX, avY, avR, 0, Math.PI * 2);
                ctx.clip();
                ctx.drawImage(miniImg, avX - avR, avY - avR, avR * 2, avR * 2);
                ctx.restore();
              }
              if (drawMiniRing) {
                this.drawRootCommunityRing(ctx, avX, avY, avR, 1.5);
              } else {
                ctx.beginPath();
                ctx.arc(avX, avY, avR, 0, Math.PI * 2);
                ctx.strokeStyle = isLabelHovered ? "#ffffff" : accentColor;
                ctx.lineWidth = 1;
                ctx.stroke();
              }
            } else {
              // Crisp colored circular monogram badge when user has no profile photo (or while decoding)
              ctx.fillStyle = this.nodeColorCss(idx);
              ctx.beginPath();
              ctx.arc(avX, avY, avR, 0, Math.PI * 2);
              ctx.fill();
              if (drawMiniRing) {
                this.drawRootCommunityRing(ctx, avX, avY, avR, 1.5);
              } else {
                ctx.strokeStyle = isLabelHovered ? "#ffffff" : accentColor;
                ctx.lineWidth = 1;
                ctx.stroke();
              }
              const initial = (Array.from(label.trim())[0] || "?").toUpperCase();
              ctx.save();
              ctx.font = "700 9.5px ui-sans-serif, system-ui, -apple-system, sans-serif";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillStyle = "#090b13";
              ctx.fillText(initial, avX, avY + 0.5);
              ctx.restore();
            }
          }

          if (relGlyph) {
            ctx.font = REGULAR_LABEL_FONT;
            ctx.fillStyle = relColor;
            ctx.fillText(relGlyph, boxX + (showMiniAvatar ? 22 : 7), ly + 0.5);
          }

          ctx.font = labelFont;
          ctx.fillStyle = isPlaceholder
            ? isLabelHovered || priority
              ? "rgba(210, 222, 240, 0.88)"
              : "rgba(154, 170, 196, 0.72)"
            : isLabelHovered || priority
              ? "#ffffff"
              : "rgba(235, 242, 255, 0.92)";
          ctx.fillText(label, boxX + padLeft, ly + 0.5);
          if (hoverIndicator.kind !== "none") {
            drawDistanceIndicator(boxX + padLeft + textW + 5, ly, hoverIndicator);
          }
          ctx.restore();
        };

        if (deferPaint) {
          deferredHoveredPaint = paintLabel;
        } else if (repOpts?.dimmed) {
          // Paint dimmed background landmark labels immediately behind spotlight links
          paintLabel();
        } else {
          foregroundLabelPaints.push(paintLabel);
        }
        return true;
      };

      const computeOrderedClusterReps = (): { orderedReps: number[]; orderedPrimaryEnd: number } => {
        const rawPrimaryEnd = Math.min(this.primaryClusterRepCount, this.clusterRepIndices.length);
        const pos = this.positions;
        const hasPos = pos.length >= N * 3;
        const centerX = this.width * 0.5;
        const centerY = this.height * 0.5;
        const rankRangeByProximity = (start: number, end: number): number[] => {
          const items: { idx: number; distSq: number }[] = [];
          for (let i = start; i < end; i++) {
            const idx = this.clusterRepIndices[i];
            if (idx === data.rootIndex) continue;
            const sz = this.screenZ[idx];
            if (sz < -1 || sz > 1) continue;
            const sx = this.screenX[idx];
            const sy = this.screenY[idx];
            if (sx < -24 || sx > this.width + 24 || sy < -24 || sy > this.height + 24) continue;
            let distSq: number;
            if (this.is3D && hasPos) {
              const o = idx * 3;
              const dx = pos[o] - this.camX;
              const dy = pos[o + 1] - this.camY;
              const dz = pos[o + 2] - this.camZ;
              distSq = dx * dx + dy * dy + dz * dz;
            } else {
              const dx = sx - centerX;
              const dy = sy - centerY;
              distSq = dx * dx + dy * dy;
            }
            items.push({ idx, distSq });
          }
          if (items.length > 1) {
            items.sort((a, b) => a.distSq - b.distSq);
          }
          const out = new Array<number>(items.length);
          for (let i = 0; i < items.length; i++) out[i] = items[i].idx;
          return out;
        };

        const nearestPrimaries = rankRangeByProximity(0, rawPrimaryEnd);
        const nearestSecondaries = rankRangeByProximity(rawPrimaryEnd, this.clusterRepIndices.length);
        return {
          orderedPrimaryEnd: nearestPrimaries.length,
          orderedReps:
            nearestSecondaries.length > 0
              ? nearestPrimaries.concat(nearestSecondaries)
              : nearestPrimaries,
        };
      };

      // Reserve any hovered visible label FIRST at its exact pinned anchor so no overlap, layout shift,
      // or incoming live event can ever displace or fade it out while the cursor stays on it; paint it on top last.
      if (this.hoveredLabelIndex >= 0 && this.pinnedLabelMeta?.idx === this.hoveredLabelIndex) {
        const liveHover = liveActors.get(this.hoveredLabelIndex);
        const pinnedOverlay = liveHover
          ? {
              alpha: 1.0,
              css: liveHover.css,
              glyph: liveHover.glyph,
              eventContext: liveHover.eventContext ?? this.pinnedLabelMeta.liveOverlay?.eventContext,
            }
          : this.pinnedLabelMeta.liveOverlay
            ? { alpha: 1.0, ...this.pinnedLabelMeta.liveOverlay }
            : undefined;
        tryDrawLabel(
          this.hoveredLabelIndex,
          true,
          pinnedOverlay,
          {
            side: this.pinnedLabelMeta.side,
            anchorR: this.pinnedLabelMeta.anchorR,
            showMiniAvatar: this.pinnedLabelMeta.showMiniAvatar,
          },
          true
        );
      }

      if (this.externalHoverIndex >= 0) {
        tryDrawLabel(this.externalHoverIndex, true);
      }
      if (this.spotlightIndex >= 0) {
        tryDrawLabel(this.spotlightIndex, true);
      } else if (this.selectedIndex >= 0) {
        tryDrawLabel(this.selectedIndex, true);
      }
      if (
        data.rootIndex !== this.spotlightIndex &&
        data.rootIndex !== this.selectedIndex &&
        (this.spotlightIndex === -1 || this.spotlightNeighbors.has(data.rootIndex))
      ) {
        tryDrawLabel(data.rootIndex, true);
      }

      const maxAmbient = this.width < 640 ? 14 : 26;
      if (this.spotlightIndex >= 0) {
        // Prioritize foreground labels for direct neighbors of the spotlighted node
        const nbList = Array.from(this.spotlightNeighbors);
        nbList.sort((a, b) => data.followerCounts[b] - data.followerCounts[a]);
        for (let i = 0; i < nbList.length && placed.length < maxAmbient; i++) {
          const idx = nbList[i];
          if (idx === this.spotlightIndex || idx === data.rootIndex) continue;
          tryDrawLabel(idx, false);
        }

        // Keep root & community landmarks softly dimmed behind spotlight links in non-overlapping slots
        if (data.rootIndex !== this.spotlightIndex && !drawnLabelIndices.has(data.rootIndex)) {
          tryDrawLabel(data.rootIndex, false, undefined, undefined, false, {
            tryAllSides: true,
            dimmed: true,
          });
        }
        if (this.showClusterLabels && placed.length < maxAmbient) {
          const { orderedReps } = computeOrderedClusterReps();
          for (let i = 0; i < orderedReps.length && placed.length < maxAmbient; i++) {
            const idx = orderedReps[i];
            if (drawnLabelIndices.has(idx)) continue;
            tryDrawLabel(idx, false, undefined, undefined, false, {
              tryAllSides: true,
              clusterAccent: true,
              dimmed: true,
            });
          }
          for (let i = 0; i < this.topLabelIndices.length && placed.length < maxAmbient; i++) {
            const idx = this.topLabelIndices[i];
            if (idx === data.rootIndex || drawnLabelIndices.has(idx)) continue;
            tryDrawLabel(idx, false, undefined, undefined, false, { dimmed: true });
          }
        }
      } else {
        let repCursor = 0;
        let hubCursor = 0;
        let orderedReps: number[] = this.clusterRepIndices;
        let orderedPrimaryEnd = Math.min(this.primaryClusterRepCount, this.clusterRepIndices.length);

        if (this.showClusterLabels) {
          // 1. Prioritize communities nearest to the camera (in 3D) or viewport center (in 2D),
          // keeping primary top users ahead of secondary reps while capping only visible on-screen pills.
          const ranked = computeOrderedClusterReps();
          orderedReps = ranked.orderedReps;
          orderedPrimaryEnd = ranked.orderedPrimaryEnd;

          const coreReps = this.width < 640 ? 8 : 14;
          let repsPlaced = 0;
          for (; repCursor < orderedPrimaryEnd && repsPlaced < coreReps; repCursor++) {
            const idx = orderedReps[repCursor];
            if (
              tryDrawLabel(idx, false, undefined, undefined, false, {
                tryAllSides: true,
                clusterAccent: true,
              })
            ) {
              repsPlaced++;
            }
          }

          // Fill core landmarks from global hubs if clusters aren't ready yet
          const coreHubs = this.width < 640 ? 6 : 10;
          let hubsPlaced = repsPlaced;
          for (; hubCursor < this.topLabelIndices.length && hubsPlaced < coreHubs; hubCursor++) {
            const idx = this.topLabelIndices[hubCursor];
            if (idx === data.rootIndex) continue;
            if (tryDrawLabel(idx, false)) hubsPlaced++;
          }
        }

        // 2. Draw live event pills (both targeted source/destination AND non-targeted twinklers), sticky in slots until faded
        for (const existingId of Array.from(this.activeLivePillIds)) {
          if (!liveActors.has(existingId) && existingId !== this.hoveredLabelIndex) {
            this.activeLivePillIds.delete(existingId);
          }
        }
        if (liveActors.size > 0) {
          const maxLivePills = this.width < 640 ? 4 : 8;
          let drawnLive =
            this.hoveredLabelIndex >= 0 && this.activeLivePillIds.has(this.hoveredLabelIndex) ? 1 : 0;

          for (const id of this.activeLivePillIds) {
            if (drawnLive >= maxLivePills) break;
            if (id === this.hoveredLabelIndex) continue;
            const la = liveActors.get(id);
            if (
              la &&
              tryDrawLabel(la.idx, false, {
                alpha: la.alpha,
                css: la.css,
                glyph: la.glyph,
                eventContext: la.eventContext,
              })
            ) {
              drawnLive++;
            }
          }

          if (drawnLive < maxLivePills) {
            const liveRanked = Array.from(liveActors.values()).sort((a, b) => b.startMs - a.startMs);
            for (let i = 0; i < liveRanked.length && drawnLive < maxLivePills; i++) {
              const la = liveRanked[i];
              if (this.activeLivePillIds.has(la.idx)) continue;
              if (
                tryDrawLabel(la.idx, false, {
                  alpha: la.alpha,
                  css: la.css,
                  glyph: la.glyph,
                  eventContext: la.eventContext,
                })
              ) {
                this.activeLivePillIds.add(la.idx);
                drawnLive++;
              }
            }
          }
        }

        // 3. Fill remaining visible slots with further nearest on-screen community reps then global hubs
        if (this.showClusterLabels) {
          for (; repCursor < orderedReps.length && placed.length < maxAmbient; repCursor++) {
            const idx = orderedReps[repCursor];
            tryDrawLabel(idx, false, undefined, undefined, false, {
              tryAllSides: true,
              clusterAccent: true,
            });
          }
          for (; hubCursor < this.topLabelIndices.length && placed.length < maxAmbient; hubCursor++) {
            const idx = this.topLabelIndices[hubCursor];
            if (idx === data.rootIndex) continue;
            tryDrawLabel(idx, false);
          }
        }
      }
    }

    // 2. Draw crisp spotlight directed links & arrowheads ON TOP of dimmed background avatars & labels
    drawSpotlightLinks();

    // 3. Draw foreground circular avatars (spotlighted user, spotlight neighbors, hovered, or all normal avatars)
    if (foregroundAvatars.length > 0) {
      paintAvatars(foregroundAvatars);
    }

    // 4. Calm single-node selection & hover rings (no spiderweb flash, no dimming!)
    if (this.selectedIndex >= 0 && this.selectedIndex < N && this.spotlightIndex === -1) {
      const si = this.selectedIndex;
      const sz = this.screenZ[si];
      if (sz >= -1 && sz <= 1) {
        const sx = this.screenX[si];
        const sy = this.screenY[si];
        const r = Math.max(avatarDrawnRadius.get(si) ?? this.screenR[si], 7);
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 7.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
        ctx.lineWidth = 3.0;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.94)";
        ctx.lineWidth = 1.8;
        ctx.stroke();
        ctx.restore();
      }
    }

    if (this.hoveredIndex >= 0 && this.hoveredIndex < N && this.hoveredIndex !== this.selectedIndex) {
      const hi = this.hoveredIndex;
      const sz = this.screenZ[hi];
      if (sz >= -1 && sz <= 1) {
        const sx = this.screenX[hi];
        const sy = this.screenY[hi];
        const r = Math.max(avatarDrawnRadius.get(hi) ?? this.screenR[hi], 6);
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.82)";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }
    }

    if (this.externalHoverIndex >= 0 && this.externalHoverIndex < N) {
      const ei = this.externalHoverIndex;
      const sz = this.screenZ[ei];
      if (sz >= -1 && sz <= 1) {
        const sx = this.screenX[ei];
        const sy = this.screenY[ei];
        const r = Math.max(avatarDrawnRadius.get(ei) ?? this.screenR[ei], 7);
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 7.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(167, 139, 250, 0.55)";
        ctx.lineWidth = 4.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.96)";
        ctx.lineWidth = 1.9;
        ctx.stroke();
        ctx.restore();
      }
    }

    if (!this.showLabels) {
      this.avatarCache.endFrame();
      ctx.restore();
      return;
    }

    // 5. Paint foreground node labels & hovered pill on top of spotlight links and avatars
    for (let i = 0; i < foregroundLabelPaints.length; i++) {
      foregroundLabelPaints[i]();
    }
    const paintHovered = deferredHoveredPaint as (() => void) | null;
    if (paintHovered) {
      paintHovered();
    }

    // Hovering any drawn circular avatar that doesn't already have a label pill shows a crisp
    // name + social-graph indicator pill cleanly centered below the avatar (flipping above near bottom edge).
    if (
      this.hoveredIndex >= 0 &&
      this.hoveredIndex < N &&
      avatarDrawnRadius.has(this.hoveredIndex) &&
      !drawnLabelIndices.has(this.hoveredIndex)
    ) {
      const hi = this.hoveredIndex;
      const sz = this.screenZ[hi];
      if (sz >= -1 && sz <= 1) {
        const sx = this.screenX[hi];
        const sy = this.screenY[hi];
        const avR = avatarDrawnRadius.get(hi)!;
        const isPlaceholder = !hasRealDisplayName(data.names[hi], data.nip05s[hi]);
        const rawLabel = formatDisplayName(data.names[hi], data.pubKeys[hi], data.nip05s[hi]);
        const label = truncateCodePoints(rawLabel, 24);
        const labelFont = isPlaceholder ? PLACEHOLDER_LABEL_FONT : REGULAR_LABEL_FONT;
        const widthKey = isPlaceholder ? `i:${label}` : label;
        let textW = this.labelWidthCache.get(widthKey);
        if (textW === undefined) {
          ctx.font = labelFont;
          textW = ctx.measureText(label).width;
          if (this.labelWidthCache.size > 1024) this.labelWidthCache.clear();
          this.labelWidthCache.set(widthKey, textW);
        }

        const ind = getNodeDistanceIndicator(hi);
        const indW = measureDistanceIndicator(ind);
        const indSpace = indW > 0 ? 5 + indW : 0;
        const padX = 9;
        const boxH = 22;
        const boxW = padX + textW + indSpace + padX;
        const pillRadius = boxH * 0.5;
        const boxX = Math.max(8, Math.min(this.width - boxW - 8, sx - boxW * 0.5));
        const belowY = sy + avR + 9;
        const boxY =
          belowY + boxH <= this.height - 8
            ? belowY
            : Math.max(8, sy - avR - boxH - 9);
        const ly = boxY + boxH * 0.5;

        ctx.save();
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = "rgba(15, 22, 42, 0.95)";
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, boxW, boxH, pillRadius);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
        ctx.lineWidth = 1.1;
        ctx.stroke();

        ctx.font = labelFont;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isPlaceholder ? "rgba(210, 222, 240, 0.90)" : "#ffffff";
        ctx.fillText(label, boxX + padX, ly + 0.5);
        if (ind.kind !== "none") {
          drawDistanceIndicator(boxX + padX + textW + 5, ly, ind);
        }
        ctx.restore();
      }
    }

    // 3D void-return indicator: when facing empty space, point along the shortest turn back to the graph.
    if (this.is3D && this.positions.length >= 3) {
      const basis = this.getCameraBasis();
      const indicator = computeVoidReturnDirection(
        this.positions,
        data.nodeCount,
        this.mvpMat,
        this.camX,
        this.camY,
        this.camZ,
        basis,
        this.clusterInfos
      );
      const targetAlpha = indicator ? 1 : 0;
      const alphaK = 1 - Math.exp(-Math.min(dtSec, 0.08) * 12);
      this.voidArrowAlpha += (targetAlpha - this.voidArrowAlpha) * alphaK;
      if (this.voidArrowAlpha < 0.01 && targetAlpha === 0) {
        this.voidArrowAlpha = 0;
      }

      if (indicator) {
        if (!this.voidArrowHasAngle || this.voidArrowAlpha < 0.06) {
          this.voidArrowAngle = indicator.angle;
          this.voidArrowHasAngle = true;
        } else {
          const angleDiff = Math.atan2(
            Math.sin(indicator.angle - this.voidArrowAngle),
            Math.cos(indicator.angle - this.voidArrowAngle)
          );
          this.voidArrowAngle += angleDiff * (1 - Math.exp(-Math.min(dtSec, 0.08) * 18));
        }
      }

      this.voidArrowAnimating = Boolean(indicator) || this.voidArrowAlpha > 0.01;

      if (this.voidArrowAlpha > 0.015) {
        const angle = this.voidArrowAngle;
        const nx = Math.cos(angle);
        const ny = Math.sin(angle);
        const cx = this.width * 0.5;
        const cy = this.height * 0.5;
        const rx = Math.max(48, cx - 50);
        const ry = Math.max(48, cy - 82);
        // Smooth squircle perimeter keeps the arrow clear of top/bottom HUD bars and corner controls.
        const denom = Math.pow(
          Math.pow(Math.abs(nx) / rx, 3) + Math.pow(Math.abs(ny) / ry, 3),
          1 / 3
        );
        const distToEdge = denom > 1e-6 ? 1 / denom : Math.min(rx, ry);
        const ax = cx + nx * distToEdge;
        const ay = cy + ny * distToEdge;

        const prevTarget = this.voidArrowPos;
        this.voidArrowPos = {
          x: ax,
          y: ay,
          r: 28,
          targetX: indicator ? indicator.targetX : (prevTarget?.targetX ?? 0),
          targetY: indicator ? indicator.targetY : (prevTarget?.targetY ?? 0),
          targetZ: indicator ? indicator.targetZ : (prevTarget?.targetZ ?? 0),
        };

        const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.0045);
        const alpha = this.voidArrowAlpha;
        const hovered = this.voidArrowHovered;
        const pillR = hovered ? 23 : 21;

        ctx.save();
        ctx.translate(ax, ay);
        ctx.globalAlpha = alpha;

        // Soft outer aura
        const glowR = pillR + 10 + pulse * 4;
        const grad = ctx.createRadialGradient(0, 0, pillR * 0.6, 0, 0, glowR);
        grad.addColorStop(0, hovered ? "rgba(139, 92, 246, 0.34)" : "rgba(56, 189, 248, 0.24)");
        grad.addColorStop(1, "rgba(14, 19, 34, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Glassy circular button surface
        ctx.fillStyle = hovered ? "rgba(30, 41, 68, 0.88)" : "rgba(14, 19, 34, 0.8)";
        ctx.beginPath();
        ctx.arc(0, 0, pillR, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = hovered
          ? "rgba(167, 139, 250, 0.9)"
          : `rgba(125, 211, 252, ${(0.52 + pulse * 0.24).toFixed(2)})`;
        ctx.lineWidth = hovered ? 1.75 : 1.35;
        ctx.stroke();

        // Bold filled directional arrow pointing along (nx, ny)
        ctx.rotate(angle);
        ctx.fillStyle = hovered ? "#ffffff" : "#e0f2fe";
        ctx.beginPath();
        ctx.moveTo(9.5, 0);
        ctx.lineTo(-4.5, -7.2);
        ctx.lineTo(-1.8, 0);
        ctx.lineTo(-4.5, 7.2);
        ctx.closePath();
        ctx.fill();

        ctx.restore();
      } else {
        this.voidArrowPos = null;
        this.voidArrowHovered = false;
      }
    } else {
      this.voidArrowPos = null;
      this.voidArrowHovered = false;
      this.voidArrowAnimating = false;
    }

    // 4. Crisp dark-core circle badges with colored border & outer glow on flying live sparkles
    if (this.cometHeadCount > 0 && this.spotlightIndex === -1) {
      const maxBadges = 28;
      let drawnBadges = 0;
      for (let h = 0; h < this.cometHeadCount && drawnBadges < maxBadges; h++) {
        const icon = this.cometHeadIcons[h];
        if (!icon) continue;
        const alpha = this.cometHeadAlphas[h];
        if (alpha < 0.08) continue;
        const proj = this.projectPoint(
          this.cometHeadPos[h * 3],
          this.cometHeadPos[h * 3 + 1],
          this.cometHeadPos[h * 3 + 2]
        );
        if (!proj || proj[2] < -1 || proj[2] > 1) continue;
        const bx = proj[0];
        const by = proj[1];
        if (bx < -22 || bx > this.width + 22 || by < -22 || by > this.height + 22) continue;
        drawnBadges++;

        const r255 = Math.round(this.cometHeadColors[h * 3] * 255);
        const g255 = Math.round(this.cometHeadColors[h * 3 + 1] * 255);
        const b255 = Math.round(this.cometHeadColors[h * 3 + 2] * 255);
        const badgeColor = `rgb(${r255}, ${g255}, ${b255})`;

        ctx.save();
        ctx.translate(bx, by);
        ctx.globalAlpha = Math.min(1, alpha * 0.97);

        // Dark-core circle badge with colored border & subtle outer glow
        ctx.beginPath();
        ctx.arc(0, 0, 8.3, 0, Math.PI * 2);
        ctx.shadowColor = `rgba(${r255}, ${g255}, ${b255}, 0.52)`;
        ctx.shadowBlur = 5.5;
        ctx.fillStyle = "rgba(9, 12, 24, 0.88)";
        ctx.fill();
        ctx.strokeStyle = badgeColor;
        ctx.lineWidth = 1.35;
        ctx.stroke();

        // Keep inner glyph razor sharp inside the circle
        ctx.shadowBlur = 0;

        const customImg = icon.emojiUrl ? this.avatarCache.getOrLoad(icon.emojiUrl, 900) : null;
        if (customImg) {
          ctx.drawImage(customImg, -5.5, -5.5, 11, 11);
        } else if (icon.emoji) {
          ctx.font = "10.5px ui-sans-serif, system-ui, -apple-system, Apple Color Emoji, Segoe UI Emoji, sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = "#ffffff";
          ctx.fillText(icon.emoji, 0, 0.6);
        } else if (icon.kind === "reaction") {
          // Crisp filled heart
          ctx.fillStyle = badgeColor;
          ctx.beginPath();
          ctx.moveTo(0, 4.1);
          ctx.bezierCurveTo(-4.8, 1.3, -4.9, -3.3, -2.2, -3.8);
          ctx.bezierCurveTo(-0.8, -4.1, 0, -2.8, 0, -2.1);
          ctx.bezierCurveTo(0, -2.8, 0.8, -4.1, 2.2, -3.8);
          ctx.bezierCurveTo(4.9, -3.3, 4.8, 1.3, 0, 4.1);
          ctx.closePath();
          ctx.fill();
        } else if (icon.kind === "reply" || icon.kind === "note") {
          // Crisp filled speech bubble
          ctx.fillStyle = badgeColor;
          ctx.beginPath();
          ctx.arc(0, -0.5, 4.1, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.moveTo(-2.6, 2.1);
          ctx.lineTo(-4.0, 4.5);
          ctx.lineTo(-0.3, 3.2);
          ctx.closePath();
          ctx.fill();
        } else if (icon.kind === "zap") {
          // Crisp filled lightning bolt
          ctx.fillStyle = badgeColor;
          ctx.beginPath();
          ctx.moveTo(0.8, -4.7);
          ctx.lineTo(-3.4, 0.5);
          ctx.lineTo(-0.2, 0.5);
          ctx.lineTo(-1.1, 4.7);
          ctx.lineTo(3.4, -0.7);
          ctx.lineTo(0.2, -0.7);
          ctx.closePath();
          ctx.fill();
        } else if (icon.kind === "repost") {
          // Crisp compact repost arrows
          ctx.strokeStyle = badgeColor;
          ctx.lineWidth = 1.45;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.beginPath();
          ctx.moveTo(-3.6, -1.6);
          ctx.lineTo(3.2, -1.6);
          ctx.moveTo(1.6, -3.3);
          ctx.lineTo(3.4, -1.6);
          ctx.lineTo(1.6, 0.1);
          ctx.moveTo(3.6, 1.8);
          ctx.lineTo(-3.2, 1.8);
          ctx.moveTo(-1.6, 0.1);
          ctx.lineTo(-3.4, 1.8);
          ctx.lineTo(-1.6, 3.5);
          ctx.stroke();
        } else if (icon.kind === "follow") {
          // Crisp plus
          ctx.strokeStyle = badgeColor;
          ctx.lineWidth = 1.8;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(0, -3.6);
          ctx.lineTo(0, 3.6);
          ctx.moveTo(-3.6, 0);
          ctx.lineTo(3.6, 0);
          ctx.stroke();
        } else if (icon.kind === "unfollow") {
          // Crisp minus
          ctx.strokeStyle = badgeColor;
          ctx.lineWidth = 1.9;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(-3.8, 0);
          ctx.lineTo(3.8, 0);
          ctx.stroke();
        } else if (icon.kind === "mute") {
          // Crisp X mark
          ctx.strokeStyle = badgeColor;
          ctx.lineWidth = 1.7;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(-3.1, -3.1);
          ctx.lineTo(3.1, 3.1);
          ctx.moveTo(3.1, -3.1);
          ctx.lineTo(-3.1, 3.1);
          ctx.stroke();
        }

        ctx.restore();
      }
    }

    // Minimal center FPS reticle while pointer-locked in 3D Fly Mode
    if (this.is3D && this.flyMode3D && this.pointerLocked) {
      const cx = this.width * 0.5;
      const cy = this.height * 0.5;
      const aiming = this.hoveredIndex >= 0 || this.hoveredLabelIndex >= 0;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, aiming ? 9.5 : 7.5, 0, Math.PI * 2);
      ctx.strokeStyle = aiming ? "rgba(196, 181, 253, 0.92)" : "rgba(226, 232, 240, 0.55)";
      ctx.lineWidth = aiming ? 1.6 : 1.15;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, aiming ? 2.2 : 1.7, 0, Math.PI * 2);
      ctx.fillStyle = aiming ? "#ffffff" : "rgba(241, 245, 249, 0.85)";
      ctx.fill();
      ctx.restore();
    }

    this.avatarCache.endFrame();
    ctx.restore();
  }

  private stepKeyboardPan(dtSec: number): boolean {
    const is3DFly = this.is3D && this.flyMode3D;
    let moveRight = 0;
    let moveForward = 0;
    let moveUp = 0;
    let zoomDir = 0;

    if (this.keysDown.has("a") || this.keysDown.has("arrowleft")) moveRight -= 1;
    if (this.keysDown.has("d") || this.keysDown.has("arrowright")) moveRight += 1;
    if (is3DFly) {
      if (this.keysDown.has("w") || this.keysDown.has("arrowup")) moveForward += 1;
      if (this.keysDown.has("s") || this.keysDown.has("arrowdown")) moveForward -= 1;
      if (this.keysDown.has("e") || this.keysDown.has(" ")) moveUp += 1;
      if (this.keysDown.has("q") || this.keysDown.has("c")) moveUp -= 1;
      if (this.keysDown.has("=") || this.keysDown.has("+")) moveForward += 1;
      if (this.keysDown.has("-") || this.keysDown.has("_")) moveForward -= 1;
      moveForward = Math.max(-1, Math.min(1, moveForward + this.virtualMoveForward));
      moveRight = Math.max(-1, Math.min(1, moveRight + this.virtualMoveRight));
      moveUp = Math.max(-1, Math.min(1, moveUp + this.virtualMoveUp));
    } else {
      if (this.keysDown.has("w") || this.keysDown.has("arrowup")) moveUp += 1;
      if (this.keysDown.has("s") || this.keysDown.has("arrowdown")) moveUp -= 1;
      if (this.keysDown.has("=") || this.keysDown.has("+") || this.keysDown.has("e")) zoomDir -= 1;
      if (this.keysDown.has("-") || this.keysDown.has("_") || this.keysDown.has("q")) zoomDir += 1;
    }

    const hasInput = moveRight !== 0 || moveUp !== 0 || moveForward !== 0;
    if (hasInput || zoomDir !== 0) {
      this.autoRotate = false;
      this.animatingCamera = false;
    }

    const boost = this.keysDown.has("shift") ? 2.4 : 1.0;
    let goalVx = 0;
    let goalVy = 0;
    let goalVz = 0;

    const { max2DDistance, max3DRadius } = this.getCameraBounds();
    if (is3DFly) {
      // 3D first-person fly mode: WASD flies along look/strafe basis, Space/E ascend, C/Q descend
      const mag = Math.hypot(moveForward, moveRight, moveUp);
      if (mag > 0) {
        const inv = mag > 1 ? 1 / mag : 1;
        const mf = moveForward * inv;
        const mr = moveRight * inv;
        const mu = moveUp * inv;
        const distRef = Math.max(
          150,
          Math.min(max3DRadius * 0.72, Math.hypot(this.camX, this.camY, this.camZ))
        );
        const flySpeed = distRef * 0.78 * boost;
        const { fx, fy, fz, rx, ry, rz, ux, uy, uz } = this.getCameraBasis();
        goalVx = (fx * mf + rx * mr + ux * mu) * flySpeed;
        goalVy = (fy * mf + ry * mr + uy * mu) * flySpeed;
        goalVz = (fz * mf + rz * mr + uz * mu) * flySpeed;
      }

      const smoothK = 1 - Math.exp(-Math.min(dtSec, 0.08) * 12);
      this.panVelX += (goalVx - this.panVelX) * smoothK;
      this.panVelY += (goalVy - this.panVelY) * smoothK;
      this.panVelZ += (goalVz - this.panVelZ) * smoothK;

      const velMag = Math.hypot(this.panVelX, this.panVelY, this.panVelZ);
      if (velMag > 0.4) {
        const stepDt = Math.min(dtSec, 0.05);
        this.camX += this.panVelX * stepDt;
        this.camY += this.panVelY * stepDt;
        this.camZ += this.panVelZ * stepDt;
        const r = Math.hypot(this.camX, this.camY, this.camZ);
        if (r > max3DRadius && r > 0) {
          const clamp = max3DRadius / r;
          this.camX *= clamp;
          this.camY *= clamp;
          this.camZ *= clamp;
        }
        return true;
      } else if (!hasInput) {
        this.panVelX = 0;
        this.panVelY = 0;
        this.panVelZ = 0;
      }
      return false;
    }

    if (this.is3D) {
      // 3D orbit keyboard controls: WASD / Arrows pan the orbit pivot on screen plane, +/- or Q/E zoom
      let dx = moveRight;
      let dy = moveUp;
      const len = Math.hypot(dx, dy);
      if (len > 0) {
        dx /= len;
        dy /= len;
        const panSpeed = this.distance * 0.85 * boost;
        const { rx, ry, rz, ux, uy, uz } = this.getCameraBasis();
        goalVx = (rx * dx + ux * dy) * panSpeed;
        goalVy = (ry * dx + uy * dy) * panSpeed;
        goalVz = (rz * dx + uz * dy) * panSpeed;
      }

      const smoothK = 1 - Math.exp(-Math.min(dtSec, 0.08) * 14);
      this.panVelX += (goalVx - this.panVelX) * smoothK;
      this.panVelY += (goalVy - this.panVelY) * smoothK;
      this.panVelZ += (goalVz - this.panVelZ) * smoothK;

      if (zoomDir !== 0) {
        const factor = Math.exp(zoomDir * 1.45 * boost * Math.min(dtSec, 0.08));
        this.distance = Math.max(25, Math.min(max3DRadius, this.distance * factor));
      }

      const velMag = Math.hypot(this.panVelX, this.panVelY, this.panVelZ);
      if (velMag > 0.4) {
        const stepDt = Math.min(dtSec, 0.05);
        this.targetX += this.panVelX * stepDt;
        this.targetY += this.panVelY * stepDt;
        this.targetZ += this.panVelZ * stepDt;
        const maxTargetR = max3DRadius * 0.85;
        const tr = Math.hypot(this.targetX, this.targetY, this.targetZ);
        if (tr > maxTargetR) {
          const clamp = maxTargetR / tr;
          this.targetX *= clamp;
          this.targetY *= clamp;
          this.targetZ *= clamp;
        }
        return true;
      } else if (!hasInput) {
        this.panVelX = 0;
        this.panVelY = 0;
        this.panVelZ = 0;
      }
      return zoomDir !== 0;
    }

    // 2D map pan controls: WASD / Arrows pan cleanly, +/- zooms
    let dx = moveRight;
    let dy = moveUp;
    const len = Math.hypot(dx, dy);
    if (len > 0) {
      dx /= len;
      dy /= len;
      const panSpeed = this.distance * 0.85 * boost;
      goalVx = dx * panSpeed;
      goalVy = dy * panSpeed;
    }

    const smoothK = 1 - Math.exp(-Math.min(dtSec, 0.08) * 14);
    this.panVelX += (goalVx - this.panVelX) * smoothK;
    this.panVelY += (goalVy - this.panVelY) * smoothK;
    this.panVelZ = 0;

    if (zoomDir !== 0) {
      const factor = Math.exp(zoomDir * 1.45 * boost * Math.min(dtSec, 0.08));
      this.distance = Math.max(25, Math.min(max2DDistance, this.distance * factor));
    }

    const velMag = Math.hypot(this.panVelX, this.panVelY);
    if (velMag > 0.4) {
      const stepDt = Math.min(dtSec, 0.05);
      this.targetX += this.panVelX * stepDt;
      this.targetY += this.panVelY * stepDt;
      return true;
    } else if (!hasInput) {
      this.panVelX = 0;
      this.panVelY = 0;
    }
    return zoomDir !== 0;
  }

  private startLoop(): void {
    const frame = (now: number) => {
      if (this.destroyed) return;
      this.rafId = requestAnimationFrame(frame);
      if (!this.data) return;

      const dtSec = Math.max(0.001, (now - this.lastFrameTime) * 0.001);
      this.lastFrameTime = now;

      const keyMoving = this.stepKeyboardPan(dtSec);
      this.updateLiveEffects(now);
      const hasLiveFx =
        this.activeTwinkles.length > 0 ||
        this.activeComets.length > 0 ||
        this.removedGhosts.length > 0;

      const cameraMoving =
        keyMoving ||
        this.animatingCamera ||
        this.dragging ||
        (this.is3D &&
          this.autoRotate &&
          this.hoveredIndex === -1 &&
          this.hoveredClusterId === -1 &&
          this.selectedIndex === -1 &&
          this.spotlightIndex === -1);

      if (cameraMoving) {
        this.webglDirty = true;
      }

      const liveFxOverlayDue =
        (hasLiveFx && (!this.hadLiveFx || now - this.lastLiveOverlayPaintMs >= 50)) ||
        (!hasLiveFx && this.hadLiveFx);

      const overlayNeedsProject =
        cameraMoving ||
        this.webglDirty ||
        this.gpuBuffersDirty ||
        this.labelsDirty ||
        this.animatingAvatars ||
        this.voidArrowAnimating ||
        liveFxOverlayDue;

      if (overlayNeedsProject) {
        this.updateCameraMatrix(dtSec);
        if (this.gl && this.data.nodeCount > 15_000) {
          this.projectOverlaySubset();
        } else {
          this.projectNodes();
        }
        this.labelsDirty = true;
      }

      const webglNeedsDraw =
        this.webglDirty ||
        this.gpuBuffersDirty ||
        this.staticColorsDirty ||
        this.highlightDirty ||
        this.halosDirty ||
        this.particlesDirty ||
        hasLiveFx ||
        this.hadLiveFx ||
        (this.showParticles && this.particleCount > 0);

      if (this.gl) {
        if (webglNeedsDraw) {
          this.renderWebGL((now - this.startTime) * 0.001);
          this.webglDirty = false;
        }
        if (this.labelsDirty) {
          this.renderOverlay(dtSec, now);
          this.lastLiveOverlayPaintMs = now;
          this.labelsDirty = false;
        }
      } else if (this.labelsDirty || liveFxOverlayDue) {
        this.renderCanvas2DFallback();
        this.renderOverlay(dtSec, now);
        this.lastLiveOverlayPaintMs = now;
        this.labelsDirty = false;
      }
      this.hadLiveFx = hasLiveFx;

      const recentZoomInput = now - this.lastCameraInputMs < 240;
      this.maybeScheduleViewportProfileScan(cameraMoving || recentZoomInput);

      this.fpsFrames++;
      if (now - this.fpsLastCheck >= 600) {
        const fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLastCheck));
        this.fpsFrames = 0;
        this.fpsLastCheck = now;
        if (fps !== this.lastReportedFps) {
          this.lastReportedFps = fps;
          this.callbacks.onFps?.(fps);
        }
      }
    };
    this.rafId = requestAnimationFrame(frame);
  }

  private bindEvents(): void {
    const el = this.labelCanvas;
    const activePointers = new Map<number, { x: number; y: number }>();
    let lastPinchDist = 0;
    let lastPinchMidX = 0;
    let lastPinchMidY = 0;

    const updateHoverAt = (x: number, y: number, allowCursorUpdate: boolean) => {
      const overVoidArrow = !this.pointerLocked && this.pickVoidArrow(x, y);
      if (overVoidArrow !== this.voidArrowHovered) {
        this.voidArrowHovered = overVoidArrow;
        this.labelsDirty = true;
      }
      if (overVoidArrow) {
        if (allowCursorUpdate) el.style.cursor = "pointer";
        return;
      }

      const wasLabelHovered = this.hoveredLabelIndex !== -1;
      const labelHitBox = this.pickLabelBox(x, y);
      const labelHit = labelHitBox ? labelHitBox.idx : -1;
      const avatarHit = labelHit >= 0 ? -1 : this.pickAvatar(x, y);
      let hit = labelHit >= 0 ? labelHit : avatarHit;
      let clusterHit = -1;

      if (labelHitBox) {
        if (this.hoveredLabelIndex !== labelHitBox.idx || !this.pinnedLabelMeta) {
          this.hoveredLabelIndex = labelHitBox.idx;
          this.pinnedLabelMeta = {
            idx: labelHitBox.idx,
            side: labelHitBox.side,
            anchorR: labelHitBox.anchorR,
            showMiniAvatar: labelHitBox.showMiniAvatar,
            liveOverlay: labelHitBox.liveOverlay,
          };
          this.labelsDirty = true;
        }
      } else if (avatarHit >= 0) {
        const existingBox = this.findDrawnLabelBox(avatarHit);
        if (existingBox) {
          if (this.hoveredLabelIndex !== existingBox.idx || !this.pinnedLabelMeta) {
            this.hoveredLabelIndex = existingBox.idx;
            this.pinnedLabelMeta = {
              idx: existingBox.idx,
              side: existingBox.side,
              anchorR: existingBox.anchorR,
              showMiniAvatar: existingBox.showMiniAvatar,
              liveOverlay: existingBox.liveOverlay,
            };
            this.labelsDirty = true;
          }
        } else if (this.hoveredLabelIndex !== -1) {
          this.hoveredLabelIndex = -1;
          this.pinnedLabelMeta = null;
          this.labelsDirty = true;
        }
      } else if (this.hoveredLabelIndex !== -1) {
        this.hoveredLabelIndex = -1;
        this.pinnedLabelMeta = null;
        this.labelsDirty = true;
      }

      if (hit < 0) {
        if (this.data && this.data.nodeCount > 20_000) {
          const now = performance.now();
          if (now - this.lastHoverPickMs >= 32) {
            this.lastHoverPickMs = now;
            hit = this.pickNode(x, y);
          } else {
            hit = wasLabelHovered ? -1 : this.hoveredIndex;
          }
        } else {
          hit = this.pickNode(x, y);
        }
      }

      if (hit !== this.hoveredIndex || clusterHit !== this.hoveredClusterId) {
        this.hoveredIndex = hit;
        this.hoveredClusterId = clusterHit;
        if (allowCursorUpdate) {
          el.style.cursor = hit >= 0 || clusterHit >= 0 ? "pointer" : "grab";
        }
        this.labelsDirty = true;
        const cid = hit >= 0 ? (this.clusterIds[hit] ?? 0) : -1;
        this.callbacks.onHoverNode?.(hit, x, y, cid, cid >= 0 ? this.clusterLabelFor(cid) : "");
      }
    };

    const handleNodeClick = (hit: number, liveEvent?: LiveLabelEventRef) => {
      // Progressive 2-step click cadence (no surprise camera zoom):
      // 1st click: calmly select user & load profile (no link explosion, no dimming, no zoom)
      // 2nd click on same selected node: show directed mutual / one-way connections (no zoom)
      // 3rd click on same spotlighted node: toggle spotlight links off (keep selected, no zoom)
      this.autoRotate = false;
      if (liveEvent?.eventId) {
        this.selectedIndex = hit;
        if (this.spotlightIndex !== -1) {
          this.setSpotlight(-1, false);
        } else {
          this.rebuildHighlights();
        }
        this.callbacks.onSelectionChange?.(hit);
        this.callbacks.onClickNode?.(hit, liveEvent);
        return;
      }
      if (hit === this.spotlightIndex) {
        this.selectedIndex = hit;
        this.setSpotlight(-1, false);
      } else if (hit === this.selectedIndex) {
        this.setSpotlight(hit, false);
      } else {
        this.selectedIndex = hit;
        if (this.spotlightIndex !== -1) {
          this.setSpotlight(-1, false);
        } else {
          this.rebuildHighlights();
        }
        this.callbacks.onSelectionChange?.(hit);
      }
      this.callbacks.onClickNode?.(hit);
    };

    const onPointerLockChange = () => {
      const locked = typeof document !== "undefined" && document.pointerLockElement === el;
      if (locked === this.pointerLocked) return;
      this.pointerLocked = locked;
      this.dragging = false;
      this.downHitIndex = -1;
      activePointers.clear();
      if (locked) {
        this.pointerLockedAtMs = performance.now();
        this.autoRotate = false;
        this.animatingCamera = false;
        this.voidArrowHovered = false;
        updateHoverAt(this.width * 0.5, this.height * 0.5, false);
      } else {
        this.lastPointerLockExitMs = performance.now();
        el.style.cursor = "grab";
      }
      this.labelsDirty = true;
      this.callbacks.onPointerLockChange?.(locked);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (this.pointerLocked && this.is3D && this.flyMode3D) {
        if (e.button === 2) {
          this.exitPointerLock();
          return;
        }
        if (e.button === 0) {
          const cx = this.width * 0.5;
          const cy = this.height * 0.5;
          const labelBox = this.pickLabelBox(cx, cy);
          const avatarEntry = labelBox ? null : this.pickAvatarEntry(cx, cy);
          const hit = labelBox ? labelBox.idx : avatarEntry ? avatarEntry.idx : this.pickNode(cx, cy);
          if (hit >= 0) {
            handleNodeClick(hit, labelBox?.liveOverlay?.eventContext ?? avatarEntry?.eventContext);
          } else if (this.spotlightIndex !== -1 || this.selectedIndex !== -1) {
            this.clearSelection();
            this.callbacks.onClickBackground?.();
          }
        }
        return;
      }

      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size === 2) {
        const pts = Array.from(activePointers.values());
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        lastPinchMidX = (pts[0].x + pts[1].x) * 0.5;
        lastPinchMidY = (pts[0].y + pts[1].y) * 0.5;
        this.dragMoved = true;
        this.downHitIndex = -1;
        this.hoveredLabelIndex = -1;
        this.pinnedLabelMeta = null;
        this.animatingCamera = false;
        el.setPointerCapture(e.pointerId);
        return;
      }

      this.dragging = true;
      this.dragMoved = false;
      this.dragButton = e.button;
      this.downPointerX = e.clientX;
      this.downPointerY = e.clientY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      // Remember the exact visible pill or appearing avatar pressed on pointerdown
      const lblBox = this.pickLabelBox(px, py);
      const avEntry = lblBox ? null : this.pickAvatarEntry(px, py);
      this.downHitIndex = lblBox ? lblBox.idx : avEntry ? avEntry.idx : -1;
      this.downHitLiveEvent = lblBox?.liveOverlay?.eventContext ?? avEntry?.eventContext;
      if (this.downHitIndex >= 0) {
        this.callbacks.onHoverNode?.(this.downHitIndex, px, py, -1, "");
      }
      this.autoRotate = false;
      this.animatingCamera = false;
      el.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (this.pointerLocked && this.is3D && this.flyMode3D) {
        const mx = e.movementX || 0;
        const my = e.movementY || 0;
        if (mx === 0 && my === 0) return;
        // Guard against macOS/Chrome pointer-lock entry spike on the initial frame
        if (
          performance.now() - this.pointerLockedAtMs < 60 &&
          (Math.abs(mx) > 220 || Math.abs(my) > 220)
        ) {
          return;
        }
        this.autoRotate = false;
        this.animatingCamera = false;
        const nextLook = compute3DFlyLookStep({
          yaw: this.yaw,
          pitch: this.pitch,
          dx: mx,
          dy: my,
          sensitivity: 0.0024,
        });
        this.yaw = nextLook.yaw;
        this.pitch = nextLook.pitch;
        this.webglDirty = true;
        this.labelsDirty = true;
        updateHoverAt(this.width * 0.5, this.height * 0.5, false);
        return;
      }

      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (activePointers.has(e.pointerId)) {
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // Two-finger touch pinch-to-zoom + pan (or pinch-fly + strafe in 3D Fly Mode)
      if (activePointers.size >= 2) {
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        if (lastPinchDist > 8 && dist > 8) {
          const factor = lastPinchDist / dist;
          const dx = midX - lastPinchMidX;
          const dy = midY - lastPinchMidY;
          if (!this.is3D) {
            const aspect = this.width / Math.max(1, this.height);
            const ndcX = ((midX - rect.left) / Math.max(1, this.width)) * 2 - 1;
            const ndcY = 1 - ((midY - rect.top) / Math.max(1, this.height)) * 2;
            const oldHalfH = this.distance * 0.52;
            const oldHalfW = oldHalfH * aspect;
            const worldX = this.targetX + ndcX * oldHalfW;
            const worldY = this.targetY + ndcY * oldHalfH;

            const { max2DDistance } = this.getCameraBounds();
            this.distance = Math.max(25, Math.min(max2DDistance, this.distance * factor));

            const newHalfH = this.distance * 0.52;
            const newHalfW = newHalfH * aspect;
            const unitsPerPx = (this.distance * 1.04) / Math.max(1, this.height);
            this.targetX = worldX - ndcX * newHalfW - dx * unitsPerPx;
            this.targetY = worldY - ndcY * newHalfH + dy * unitsPerPx;
          } else if (this.flyMode3D) {
            const aspect = this.width / Math.max(1, this.height);
            const ndcX = ((midX - rect.left) / Math.max(1, this.width)) * 2 - 1;
            const ndcY = 1 - ((midY - rect.top) / Math.max(1, this.height)) * 2;
            const { max3DRadius } = this.getCameraBounds();
            this.autoRotate = false;
            this.animatingCamera = false;
            const nextCam = compute3DPinchStrafeStep({
              camX: this.camX,
              camY: this.camY,
              camZ: this.camZ,
              basis: this.getCameraBasis(),
              factor,
              dx,
              dy,
              ndcX,
              ndcY,
              aspect,
              max3DRadius,
            });
            this.camX = nextCam.camX;
            this.camY = nextCam.camY;
            this.camZ = nextCam.camZ;
          } else {
            // 3D two-finger gesture: pinch zooms & two-finger drag pans 1:1 on the orbit plane
            const ndcX = ((midX - rect.left) / Math.max(1, this.width)) * 2 - 1;
            const ndcY = 1 - ((midY - rect.top) / Math.max(1, this.height)) * 2;
            const { max3DRadius } = this.getCameraBounds();
            this.autoRotate = false;
            this.animatingCamera = false;
            const nextOrbit = compute3DOrbitPinchPanStep({
              targetX: this.targetX,
              targetY: this.targetY,
              targetZ: this.targetZ,
              distance: this.distance,
              basis: this.getCameraBasis(),
              factor,
              dx,
              dy,
              ndcX,
              ndcY,
              width: this.width,
              height: this.height,
              max3DRadius,
            });
            this.targetX = nextOrbit.targetX;
            this.targetY = nextOrbit.targetY;
            this.targetZ = nextOrbit.targetZ;
            this.distance = nextOrbit.distance;
            this.syncOrbitCamPosition();
          }
          this.lastCameraInputMs = performance.now();
          this.webglDirty = true;
          this.labelsDirty = true;
        }
        lastPinchDist = dist;
        lastPinchMidX = midX;
        lastPinchMidY = midY;
        return;
      }

      if (this.dragging) {
        if (!this.dragMoved) {
          if (Math.hypot(e.clientX - this.downPointerX, e.clientY - this.downPointerY) <= 6) {
            return;
          }
          this.dragMoved = true;
          this.lastPointerX = e.clientX;
          this.lastPointerY = e.clientY;
          if (this.hoveredLabelIndex !== -1) {
            this.hoveredLabelIndex = -1;
            this.pinnedLabelMeta = null;
          }
          return;
        }
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;

        if (!this.is3D) {
          // 1:1 pixel-exact 2D map pan
          const unitsPerPx = (this.distance * 1.04) / Math.max(1, this.height);
          this.targetX -= dx * unitsPerPx;
          this.targetY += dy * unitsPerPx;
        } else if (this.flyMode3D) {
          if (
            this.dragButton === 2 ||
            this.dragButton === 1 ||
            e.shiftKey ||
            e.ctrlKey ||
            e.metaKey
          ) {
            // 3D fly-mode strafe (right/middle-drag or Shift/Ctrl/Cmd+drag)
            const { max3DRadius } = this.getCameraBounds();
            const strafeScale =
              Math.max(140, Math.min(max3DRadius * 0.75, Math.hypot(this.camX, this.camY, this.camZ))) *
              0.0014;
            const { rx, ry, rz, ux, uy, uz } = this.getCameraBasis();
            this.camX += (-rx * dx + ux * dy) * strafeScale;
            this.camY += (-ry * dx + uy * dy) * strafeScale;
            this.camZ += (-rz * dx + uz * dy) * strafeScale;
          } else {
            // 3D fly-mode FPS look via hold-drag (works immediately even without pointer lock)
            const nextLook = compute3DFlyLookStep({
              yaw: this.yaw,
              pitch: this.pitch,
              dx,
              dy,
              sensitivity: 0.0038,
            });
            this.yaw = nextLook.yaw;
            this.pitch = nextLook.pitch;
          }
        } else if (
          this.dragButton === 2 ||
          this.dragButton === 1 ||
          e.shiftKey ||
          e.ctrlKey ||
          e.metaKey
        ) {
          // 3D orbit pan (right/middle-drag, Shift/Ctrl/Cmd+drag — matches 2-finger pan on touch)
          const { max3DRadius } = this.getCameraBounds();
          const nextOrbit = compute3DOrbitPinchPanStep({
            targetX: this.targetX,
            targetY: this.targetY,
            targetZ: this.targetZ,
            distance: this.distance,
            basis: this.getCameraBasis(),
            factor: 1,
            dx,
            dy,
            ndcX: 0,
            ndcY: 0,
            width: this.width,
            height: this.height,
            max3DRadius,
          });
          this.targetX = nextOrbit.targetX;
          this.targetY = nextOrbit.targetY;
          this.targetZ = nextOrbit.targetZ;
          this.syncOrbitCamPosition();
        } else {
          // 3D orbit rotate (1-finger / left-drag rotates smoothly around target)
          this.yaw -= dx * 0.0052;
          this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.0052));
          this.syncOrbitCamPosition();
        }
        return;
      }

      updateHoverAt(x, y, true);
    };

    const onPointerUp = (e: PointerEvent) => {
      if (this.pointerLocked && this.is3D && this.flyMode3D) return;
      activePointers.delete(e.pointerId);
      if (activePointers.size < 2) {
        lastPinchDist = 0;
      }
      if (activePointers.size === 1) {
        const remaining = Array.from(activePointers.values())[0];
        this.lastPointerX = remaining.x;
        this.lastPointerY = remaining.y;
        return;
      }
      const wasDragging = this.dragging;
      const wasMoved = this.dragMoved;
      const pressedHit = this.downHitIndex;
      const pressedLiveEvent = this.downHitLiveEvent;
      const pressedButton = this.dragButton;
      this.dragging = false;
      this.downHitIndex = -1;
      this.downHitLiveEvent = undefined;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (!wasDragging) return;
      if (!wasMoved) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        if (this.pickVoidArrow(px, py) && this.voidArrowPos) {
          this.turnTowardPoint(
            this.voidArrowPos.targetX,
            this.voidArrowPos.targetY,
            this.voidArrowPos.targetZ
          );
          return;
        }
        const labelBox = this.pickLabelBox(px, py);
        if (labelBox) {
          handleNodeClick(labelBox.idx, labelBox.liveOverlay?.eventContext ?? pressedLiveEvent);
          return;
        }
        const avatarEntry = this.pickAvatarEntry(px, py);
        if (avatarEntry) {
          handleNodeClick(avatarEntry.idx, avatarEntry.eventContext ?? pressedLiveEvent);
          return;
        }
        if (pressedHit >= 0) {
          handleNodeClick(pressedHit, pressedLiveEvent);
          return;
        }
        const hit = this.pickNode(px, py);
        if (hit >= 0) {
          handleNodeClick(hit);
        } else {
          const hadSelection = this.spotlightIndex !== -1 || this.selectedIndex !== -1;
          const canLock =
            this.is3D &&
            this.flyMode3D &&
            !hadSelection &&
            pressedButton === 0 &&
            e.pointerType === "mouse" &&
            this.callbacks.canLockPointerOnEmptyClick?.() !== false;
          if (canLock) {
            this.requestPointerLock();
            return;
          }
          if (hadSelection) {
            // Clicking empty background clears spotlight / selection cleanly
            this.clearSelection();
          }
          this.callbacks.onClickBackground?.();
        }
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      activePointers.delete(e.pointerId);
      if (activePointers.size < 2) lastPinchDist = 0;
      if (activePointers.size === 0) {
        this.dragging = false;
        this.downHitIndex = -1;
        this.downHitLiveEvent = undefined;
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      this.animatingCamera = false;
      this.lastCameraInputMs = performance.now();
      const rect = el.getBoundingClientRect();
      const px = this.pointerLocked ? this.width * 0.5 : e.clientX - rect.left;
      const py = this.pointerLocked ? this.height * 0.5 : e.clientY - rect.top;
      const aspect = this.width / Math.max(1, this.height);
      const ndcX = (px / Math.max(1, this.width)) * 2 - 1;
      const ndcY = 1 - (py / Math.max(1, this.height)) * 2;

      const { max2DDistance, max3DRadius } = this.getCameraBounds();
      if (this.is3D && this.flyMode3D) {
        // 3D Fly Mode: scroll flies smoothly along cursor / crosshair ray
        const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
        const { fx, fy, fz, rx, ry, rz, ux, uy, uz } = this.getCameraBasis();
        let rayX = fx + rx * (ndcX * tanHalfFov * aspect) + ux * (ndcY * tanHalfFov);
        let rayY = fy + ry * (ndcX * tanHalfFov * aspect) + uy * (ndcY * tanHalfFov);
        let rayZ = fz + rz * (ndcX * tanHalfFov * aspect) + uz * (ndcY * tanHalfFov);
        const rLen = Math.hypot(rayX, rayY, rayZ) || 1;
        rayX /= rLen;
        rayY /= rLen;
        rayZ /= rLen;

        const refDist = Math.max(
          145,
          Math.min(max3DRadius * 0.75, Math.hypot(this.camX, this.camY, this.camZ))
        );
        const step = -e.deltaY * 0.0012 * refDist;
        this.camX += rayX * step;
        this.camY += rayY * step;
        this.camZ += rayZ * step;
        const r = Math.hypot(this.camX, this.camY, this.camZ);
        if (r > max3DRadius && r > 0) {
          const clamp = max3DRadius / r;
          this.camX *= clamp;
          this.camY *= clamp;
          this.camZ *= clamp;
        }
      } else if (this.is3D) {
        // 3D orbit zoom-to-cursor (same gesture semantics as 2D & mobile pinch-zoom)
        const factor = Math.exp(e.deltaY * 0.0012);
        const nextOrbit = compute3DOrbitPinchPanStep({
          targetX: this.targetX,
          targetY: this.targetY,
          targetZ: this.targetZ,
          distance: this.distance,
          basis: this.getCameraBasis(),
          factor,
          dx: 0,
          dy: 0,
          ndcX,
          ndcY,
          width: this.width,
          height: this.height,
          max3DRadius,
        });
        this.targetX = nextOrbit.targetX;
        this.targetY = nextOrbit.targetY;
        this.targetZ = nextOrbit.targetZ;
        this.distance = nextOrbit.distance;
        this.syncOrbitCamPosition();
      } else {
        // 2D Map zoom-to-cursor (pins world point under pointer like Google Maps / Figma)
        const oldHalfH = this.distance * 0.52;
        const oldHalfW = oldHalfH * aspect;
        const worldX = this.targetX + ndcX * oldHalfW;
        const worldY = this.targetY + ndcY * oldHalfH;

        const factor = Math.exp(e.deltaY * 0.0012);
        this.distance = Math.max(25, Math.min(max2DDistance, this.distance * factor));

        const newHalfH = this.distance * 0.52;
        const newHalfW = newHalfH * aspect;
        this.targetX = worldX - ndcX * newHalfW;
        this.targetY = worldY - ndcY * newHalfH;
      }
      this.webglDirty = true;
      this.labelsDirty = true;
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onPointerLeave = () => {
      if (this.pointerLocked) return;
      if (this.hoveredIndex !== -1 || this.hoveredLabelIndex !== -1 || this.hoveredClusterId !== -1) {
        this.hoveredIndex = -1;
        this.hoveredLabelIndex = -1;
        this.pinnedLabelMeta = null;
        this.hoveredClusterId = -1;
        this.labelsDirty = true;
        this.callbacks.onHoverNode?.(-1, 0, 0, -1, "");
      }
    };

    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
    };

    const PAN_KEYS = new Set([
      "w",
      "a",
      "s",
      "d",
      "q",
      "e",
      "c",
      " ",
      "arrowup",
      "arrowdown",
      "arrowleft",
      "arrowright",
      "=",
      "+",
      "-",
      "_",
      "shift",
    ]);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === "f" && this.is3D && this.flyMode3D && !e.repeat) {
        if (this.pointerLocked) {
          this.exitPointerLock();
        } else {
          this.requestPointerLock();
        }
        return;
      }
      if (!PAN_KEYS.has(k)) return;
      if (k === " " && !(this.is3D && this.flyMode3D)) return;
      if (k.startsWith("arrow") || (k === " " && this.is3D && this.flyMode3D)) {
        e.preventDefault();
      }
      this.keysDown.add(k);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      this.keysDown.delete(e.key.toLowerCase());
    };

    const onWindowBlur = () => {
      this.keysDown.clear();
      this.virtualMoveForward = 0;
      this.virtualMoveRight = 0;
      this.virtualMoveUp = 0;
    };

    const onDoubleClick = (e: MouseEvent) => {
      if (e.button !== 0 || this.pointerLocked) return;
      const rect = el.getBoundingClientRect();
      this.centerOnScreenPoint(e.clientX - rect.left, e.clientY - rect.top);
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerCancel);
    el.addEventListener("dblclick", onDoubleClick);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("contextmenu", onContextMenu);
    el.addEventListener("pointerleave", onPointerLeave);
    if (typeof document !== "undefined") {
      document.addEventListener("pointerlockchange", onPointerLockChange);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);

    this.unbindEvents = () => {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerCancel);
      el.removeEventListener("dblclick", onDoubleClick);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("contextmenu", onContextMenu);
      el.removeEventListener("pointerleave", onPointerLeave);
      if (typeof document !== "undefined") {
        document.removeEventListener("pointerlockchange", onPointerLockChange);
      }
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }

  private unbindEvents: () => void = () => {};

  /**
   * Release pubkeys back to the viewport prefetch queue when all relays failed or timed out
   * before completing EOSE, so zooming or panning nearby can cleanly retry them.
   */
  releaseFailedViewportProfiles(pubKeys: readonly string[]): void {
    let released = false;
    for (let i = 0; i < pubKeys.length; i++) {
      const pk = pubKeys[i]?.trim().toLowerCase();
      if (pk && this.viewportRequestedProfiles.delete(pk)) {
        released = true;
      }
    }
    if (released) {
      this.lastViewportCameraSig = "";
    }
  }

  private maybeScheduleViewportProfileScan(cameraMoving: boolean): void {
    if (!this.callbacks.onRequestVisibleProfiles || !this.data) return;
    if (this.positions.length < this.data.nodeCount * 3) return;
    if (cameraMoving) {
      if (this.viewportProfileTimer !== null) {
        clearTimeout(this.viewportProfileTimer);
        this.viewportProfileTimer = null;
        this.lastViewportCameraSig = "";
      }
      return;
    }

    const sig = this.is3D
      ? `3:${this.data.nodeCount}:${this.spotlightIndex}:${this.showAvatars ? 1 : 0}:${Math.round(this.camX * 2)}:${Math.round(this.camY * 2)}:${Math.round(this.camZ * 2)}:${Math.round(this.yaw * 50)}:${Math.round(this.pitch * 50)}`
      : `2:${this.data.nodeCount}:${this.spotlightIndex}:${this.showAvatars ? 1 : 0}:${Math.round(this.targetX * 2)}:${Math.round(this.targetY * 2)}:${Math.round(this.distance * 2)}`;

    if (sig === this.lastViewportCameraSig) return;
    this.lastViewportCameraSig = sig;
    this.viewportWaveSig = sig;
    this.viewportWaveCount = 0;

    if (this.viewportProfileTimer !== null) {
      clearTimeout(this.viewportProfileTimer);
    }
    this.viewportProfileTimer = setTimeout(() => {
      this.viewportProfileTimer = null;
      this.runViewportProfileScan();
    }, 240);
  }

  private runViewportProfileScan(): void {
    if (this.destroyed || !this.data || !this.callbacks.onRequestVisibleProfiles) return;
    const data = this.data;
    const N = data.nodeCount;
    if (N === 0 || this.positions.length < N * 3 || this.width <= 0 || this.height <= 0) return;

    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const invHw = 1 / Math.max(1, hw);
    const invHh = 1 / Math.max(1, hh);
    const nodeScale = this.getNodePointScale();
    const zoomRatio = this.defaultDistance / Math.max(35, this.distance);
    const spotlightActive = this.spotlightIndex >= 0;
    const checkedMask = this.viewportProfileChecked;
    const candidates: ViewportMissingCandidate[] = [];
    let visibleCount = 0;
    let maxCandidateRawR = 0;

    const inspectNode = (idx: number, needsProject: boolean): boolean => {
      if (needsProject) {
        this.projectSingleNode(idx, hw, hh, nodeScale);
      }
      const sz = this.screenZ[idx];
      if (sz < -1 || sz > 1) return false;
      const sx = this.screenX[idx];
      const sy = this.screenY[idx];
      if (sx < -24 || sx > this.width + 24 || sy < -24 || sy > this.height + 24) return false;
      visibleCount++;

      const missingName = !hasRealDisplayName(data.names[idx], data.nip05s[idx]);
      const missingPicture = this.showAvatars && !data.pictures[idx];
      if (!missingName && !missingPicture) return true;
      if (checkedMask && checkedMask[idx] === 1) return true;

      const pk = data.pubKeys[idx]?.toLowerCase();
      if (!pk || this.viewportRequestedProfiles.has(pk)) return true;

      const rawR = this.rawScreenR[idx];
      if (rawR > maxCandidateRawR) maxCandidateRawR = rawR;
      const nx = (sx - hw) * invHw;
      const ny = (sy - hh) * invHh;
      candidates.push({
        index: idx,
        pubKey: pk,
        missingName,
        missingPicture,
        rawScreenR: rawR,
        followerCount: data.followerCounts[idx],
        distance: data.distances[idx],
        centerDistSq: nx * nx + ny * ny,
      });
      return true;
    };

    if (spotlightActive) {
      inspectNode(this.spotlightIndex, N > 15_000);
      for (const nb of this.spotlightNeighbors) {
        if (nb !== this.spotlightIndex) {
          inspectNode(nb, N > 15_000);
        }
      }
    } else {
      this.ensureSpatialIndex();
      const offsets = this.spatialOffsets;
      const nodes = this.spatialNodes;
      const pos = this.positions;
      const dim = this.spatialDim;
      const dimMinus1 = dim - 1;
      const scanCap = 3_600;
      const rawCap = 120_000;
      let scanned = 0;
      let rawVisited = 0;

      if (!this.is3D) {
        const aspect = this.width / Math.max(1, this.height);
        const halfH = this.distance * 0.52;
        const halfW = halfH * aspect;
        const padWorld = (24 / Math.max(1, this.height)) * (halfH * 2);
        const minWX = this.targetX - halfW - padWorld;
        const maxWX = this.targetX + halfW + padWorld;
        const minWY = this.targetY - halfH - padWorld;
        const maxWY = this.targetY + halfH + padWorld;
        const gx0 = Math.max(0, Math.min(dimMinus1, Math.floor((minWX - this.spatialMinX) * this.spatialInvW)));
        const gx1 = Math.max(0, Math.min(dimMinus1, Math.floor((maxWX - this.spatialMinX) * this.spatialInvW)));
        const gy0 = Math.max(0, Math.min(dimMinus1, Math.floor((minWY - this.spatialMinY) * this.spatialInvH)));
        const gy1 = Math.max(0, Math.min(dimMinus1, Math.floor((maxWY - this.spatialMinY) * this.spatialInvH)));

        // Fast cell-count pre-check so zoomed-out overview frames bail in <0.01ms without blocking sparse edges
        let approxInCells = 0;
        for (let gy = gy0; gy <= gy1; gy++) {
          const row = gy * dim;
          for (let gx = gx0; gx <= gx1; gx++) {
            const c = row + gx;
            approxInCells += offsets[c + 1] - offsets[c];
          }
        }
        if (zoomRatio < 1.35 && approxInCells > 4_000) {
          this.lastViewportVisibleCount = approxInCells;
          return;
        }

        const needsProject = N > 15_000;
        for (let gy = gy0; gy <= gy1 && scanned < scanCap && rawVisited < rawCap; gy++) {
          const row = gy * dim;
          for (let gx = gx0; gx <= gx1 && scanned < scanCap && rawVisited < rawCap; gx++) {
            const c = row + gx;
            const start = offsets[c];
            const end = offsets[c + 1];
            for (let k = start; k < end && scanned < scanCap && rawVisited < rawCap; k++) {
              const idx = nodes[k];
              rawVisited++;
              const o = idx * 3;
              if (pos[o] < minWX || pos[o] > maxWX || pos[o + 1] < minWY || pos[o + 1] > maxWY) {
                continue;
              }
              if (inspectNode(idx, needsProject)) {
                scanned++;
              }
            }
          }
        }
      } else {
        const aspect = this.width / Math.max(1, this.height);
        const tanHalfFov = Math.tan((Math.PI / 3.4) * 0.5);
        const frustumTan = tanHalfFov * Math.hypot(aspect, 1);
        const { fx, fy, fz } = this.getCameraBasis();
        const cellR = this.spatialCellRadius;
        const dimSq = dim * dim;
        const nonEmpty = this.spatialNonEmptyCells;
        const maxCloseDepth = (this.maxNodeSize * nodeScale) / (3.6 * 2);

        const frustumCells: { cell: number; nearDepth: number; depth: number; count: number }[] = [];
        let approxFrustumNodes = 0;
        for (let ci = 0; ci < nonEmpty.length; ci++) {
          const c = nonEmpty[ci];
          const gz = Math.floor(c / dimSq);
          const rem = c - gz * dimSq;
          const gy = Math.floor(rem / dim);
          const gx = rem - gy * dim;
          const ccx = this.spatialMinX + (gx + 0.5) * this.spatialCellW;
          const ccy = this.spatialMinY + (gy + 0.5) * this.spatialCellH;
          const ccz = this.spatialMinZ + (gz + 0.5) * this.spatialCellD;
          const vx = ccx - this.camX;
          const vy = ccy - this.camY;
          const vz = ccz - this.camZ;
          const t = vx * fx + vy * fy + vz * fz;
          if (t < -cellR) continue;
          const perpSq = vx * vx + vy * vy + vz * vz - t * t;
          const coneR = Math.max(0, t) * frustumTan + cellR;
          if (perpSq > coneR * coneR) continue;
          const count = offsets[c + 1] - offsets[c];
          approxFrustumNodes += count;
          frustumCells.push({ cell: c, nearDepth: Math.max(0, t - cellR), depth: t, count });
        }

        if (frustumCells.length === 0) {
          this.lastViewportVisibleCount = 0;
          return;
        }
        frustumCells.sort((a, b) => a.nearDepth - b.nearDepth || a.depth - b.depth);
        const sparseView = approxFrustumNodes <= 420;
        const needsProject = N > 15_000;
        for (let i = 0; i < frustumCells.length && scanned < scanCap && rawVisited < rawCap; i++) {
          const entry = frustumCells[i];
          if (!sparseView && entry.depth - cellR > maxCloseDepth) break;
          const start = offsets[entry.cell];
          const end = offsets[entry.cell + 1];
          for (let k = start; k < end && scanned < scanCap && rawVisited < rawCap; k++) {
            rawVisited++;
            if (inspectNode(nodes[k], needsProject)) {
              scanned++;
            }
          }
        }
      }
    }

    const prevSparse = this.lastViewportVisibleCount <= 180;
    this.lastViewportVisibleCount = visibleCount;
    if (!this.is3D && (visibleCount <= 180) !== prevSparse) {
      this.labelsDirty = true;
    }

    if (candidates.length === 0) return;
    const waveBudget = computeViewportPrefetchWaveBudget({
      visibleCount,
      zoomRatio,
      is3D: this.is3D,
      spotlightActive,
      maxCandidateRawR,
    });
    if (waveBudget <= 0 || this.viewportWaveCount >= waveBudget) {
      return;
    }

    const batch = selectViewportMissingProfiles(
      candidates,
      this.viewportRequestedProfiles,
      VIEWPORT_PREFETCH_MAX_BATCH
    );
    if (batch.length === 0) return;

    for (let i = 0; i < batch.length; i++) {
      if (this.viewportRequestedProfiles.size >= 12_000) {
        const oldest = this.viewportRequestedProfiles.values().next().value;
        if (oldest !== undefined) this.viewportRequestedProfiles.delete(oldest);
      }
      this.viewportRequestedProfiles.add(batch[i]);
    }
    this.viewportWaveCount++;
    this.callbacks.onRequestVisibleProfiles(batch);

    // If more visible missing profiles remain in this stationary viewport, drain the next wave smoothly.
    if (candidates.length > batch.length && this.viewportWaveCount < waveBudget) {
      const expectedSig = this.viewportWaveSig;
      if (this.viewportProfileTimer !== null) {
        clearTimeout(this.viewportProfileTimer);
      }
      this.viewportProfileTimer = setTimeout(() => {
        this.viewportProfileTimer = null;
        if (!this.destroyed && this.viewportWaveSig === expectedSig) {
          this.runViewportProfileScan();
        }
      }, 520);
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.viewportProfileTimer !== null) {
      clearTimeout(this.viewportProfileTimer);
      this.viewportProfileTimer = null;
    }
    this.exitPointerLock();
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.unbindEvents();
    this.avatarCache.destroy();
    if (this.gl) {
      const gl = this.gl;
      for (const b of [
        this.haloCenterBuf,
        this.haloCornerBuf,
        this.haloRadiusBuf,
        this.haloColorBuf,
        this.haloAlphaBuf,
        this.nodePosBuf,
        this.nodeColorBuf,
        this.nodeSizeBuf,
        this.nodeHighlightBuf,
        this.edgePosBuf,
        this.edgeColorBuf,
        this.edgeAlphaBuf,
        this.partSrcBuf,
        this.partDstBuf,
        this.partPhaseBuf,
        this.partColorBuf,
        this.twinklePosBuf,
        this.twinkleColorBuf,
        this.twinkleAgeBuf,
        this.twinkleScaleBuf,
        this.cometHeadPosBuf,
        this.cometHeadColorBuf,
        this.cometHeadAlphaBuf,
        this.cometTailPosBuf,
        this.cometTailColorBuf,
        this.cometTailAlphaBuf,
      ]) {
        if (b) gl.deleteBuffer(b);
      }
      if (this.haloProg) gl.deleteProgram(this.haloProg);
      if (this.nodeProg) gl.deleteProgram(this.nodeProg);
      if (this.edgeProg) gl.deleteProgram(this.edgeProg);
      if (this.particleProg) gl.deleteProgram(this.particleProg);
      if (this.twinkleProg) gl.deleteProgram(this.twinkleProg);
      if (this.cometProg) gl.deleteProgram(this.cometProg);
    }
  }
}

export { CLUSTER_OTHER_CSS };
