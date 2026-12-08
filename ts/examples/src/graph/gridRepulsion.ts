// Zero-GC Cloud-in-Cell (CIC) Particle-Mesh repulsion solver for large graphs (N > 8,000).
// Uses bilinear (2D) / trilinear (3D) mass deposition and force interpolation on regular
// lattice vertices plus deterministic quasirandom grid-phase shifting across ticks.
//
// Because the pairwise lattice kernel is antisymmetric and CIC uses identical weights for
// deposition and interpolation:
//   1. Repulsion is C0-continuous everywhere (no hard jumps or pileups on grid cell seams).
//   2. Every particle's self-force is identically zero and total momentum is conserved.
//   3. Runtime stays strictly O(N) with zero per-tick allocations.

const USABLE_2D = 32;
const USABLE_3D = 12;
const DIM_2D = USABLE_2D + 2; // 34 -> 32 active spans + 1-cell margin for phase shift
const DIM_3D = USABLE_3D + 2; // 14 -> 12 active spans + 1-cell margin for phase shift
const MAX_GRID_CELLS = DIM_3D * DIM_3D * DIM_3D; // max(34^2 = 1156, 14^3 = 2744)

// Low-discrepancy R3 Kronecker multipliers (golden / plastic constants) for deterministic
// per-tick grid origin shifts that average out any residual lattice anisotropy.
const PHASE_X = 0.6180339887498949;
const PHASE_Y = 0.7548776662466927;
const PHASE_Z = 0.5698402909980532;

export interface GridRepulsionParams {
  nodeCount: number;
  is3D: boolean;
  repulsionStrength: number;
  phase: number;
  posX: Float32Array;
  posY: Float32Array;
  posZ: Float32Array;
  nodeWeight: Float32Array;
  pinnedMask: Uint8Array | null;
  repX: Float32Array;
  repY: Float32Array;
  repZ: Float32Array;
}

export class GridRepulsionSolver {
  private readonly gMass = new Float64Array(MAX_GRID_CELLS);
  private readonly gPosX = new Float32Array(MAX_GRID_CELLS);
  private readonly gPosY = new Float32Array(MAX_GRID_CELLS);
  private readonly gPosZ = new Float32Array(MAX_GRID_CELLS);
  private readonly gFx = new Float32Array(MAX_GRID_CELLS);
  private readonly gFy = new Float32Array(MAX_GRID_CELLS);
  private readonly gFz = new Float32Array(MAX_GRID_CELLS);
  private readonly gActive = new Int32Array(MAX_GRID_CELLS);

  // Per-node CIC base corner index & fractional offsets (grown lazily, zero per-tick GC).
  private nodeBase = new Uint16Array(0);
  private nodeTx = new Float32Array(0);
  private nodeTy = new Float32Array(0);
  private nodeTz = new Float32Array(0);

  compute(params: GridRepulsionParams): void {
    const {
      nodeCount: N,
      is3D,
      repulsionStrength,
      phase,
      posX,
      posY,
      posZ,
      nodeWeight,
      pinnedMask,
      repX,
      repY,
      repZ,
    } = params;

    if (N <= 1) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < N; i++) {
      const x = posX[i];
      const y = posY[i];
      const z = is3D ? posZ[i] : 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    const usable = is3D ? USABLE_3D : USABLE_2D;
    const dim = is3D ? DIM_3D : DIM_2D;
    const dimSq = dim * dim;
    const totalCells = is3D ? dim * dim * dim : dim * dim;

    const spanX = Math.max(maxX - minX, 20);
    const spanY = Math.max(maxY - minY, 20);
    const spanZ = is3D ? Math.max(maxZ - minZ, 20) : 1;

    const cellW = spanX / usable;
    const cellH = spanY / usable;
    const cellD = is3D ? spanZ / usable : 1;
    const invCellW = 1 / cellW;
    const invCellH = 1 / cellH;
    const invCellD = is3D ? 1 / cellD : 0;

    // Deterministic sub-cell lattice origin shift in [0, 1) * cell size.
    const shiftX = (phase * PHASE_X) % 1;
    const shiftY = (phase * PHASE_Y) % 1;
    const shiftZ = is3D ? (phase * PHASE_Z) % 1 : 0;
    const originX = minX - shiftX * cellW;
    const originY = minY - shiftY * cellH;
    const originZ = is3D ? minZ - shiftZ * cellD : 0;

    if (this.nodeBase.length < N) {
      this.nodeBase = new Uint16Array(N);
      this.nodeTx = new Float32Array(N);
      this.nodeTy = new Float32Array(N);
      this.nodeTz = new Float32Array(N);
    }

    const gMass = this.gMass;
    const gPosX = this.gPosX;
    const gPosY = this.gPosY;
    const gPosZ = this.gPosZ;
    const gFx = this.gFx;
    const gFy = this.gFy;
    const gFz = this.gFz;
    const gActive = this.gActive;
    const nodeBase = this.nodeBase;
    const nodeTx = this.nodeTx;
    const nodeTy = this.nodeTy;
    const nodeTz = this.nodeTz;

    for (let c = 0; c < totalCells; c++) {
      gMass[c] = 0;
      gFx[c] = 0;
      gFy[c] = 0;
      gFz[c] = 0;
    }

    const maxCoord = dim - 1.0001;

    // 1. Cloud-in-Cell mass deposition (bilinear in 2D, trilinear in 3D).
    if (!is3D) {
      for (let i = 0; i < N; i++) {
        let u = (posX[i] - originX) * invCellW;
        let v = (posY[i] - originY) * invCellH;
        if (u < 0) u = 0;
        else if (u > maxCoord) u = maxCoord;
        if (v < 0) v = 0;
        else if (v > maxCoord) v = maxCoord;
        const ix = u | 0;
        const iy = v | 0;
        const tx = u - ix;
        const ty = v - iy;
        const wx0 = 1 - tx;
        const wy0 = 1 - ty;
        const base = iy * dim + ix;
        nodeBase[i] = base;
        nodeTx[i] = tx;
        nodeTy[i] = ty;

        const bw = nodeWeight[i];
        gMass[base] += bw * wx0 * wy0;
        gMass[base + 1] += bw * tx * wy0;
        gMass[base + dim] += bw * wx0 * ty;
        gMass[base + dim + 1] += bw * tx * ty;
      }
    } else {
      for (let i = 0; i < N; i++) {
        let u = (posX[i] - originX) * invCellW;
        let v = (posY[i] - originY) * invCellH;
        let w = (posZ[i] - originZ) * invCellD;
        if (u < 0) u = 0;
        else if (u > maxCoord) u = maxCoord;
        if (v < 0) v = 0;
        else if (v > maxCoord) v = maxCoord;
        if (w < 0) w = 0;
        else if (w > maxCoord) w = maxCoord;
        const ix = u | 0;
        const iy = v | 0;
        const iz = w | 0;
        const tx = u - ix;
        const ty = v - iy;
        const tz = w - iz;
        const wx0 = 1 - tx;
        const wy0 = 1 - ty;
        const wz0 = 1 - tz;
        const base = iz * dimSq + iy * dim + ix;
        nodeBase[i] = base;
        nodeTx[i] = tx;
        nodeTy[i] = ty;
        nodeTz[i] = tz;

        const bw = nodeWeight[i];
        const b0 = bw * wz0;
        const b1 = bw * tz;
        gMass[base] += b0 * wx0 * wy0;
        gMass[base + 1] += b0 * tx * wy0;
        gMass[base + dim] += b0 * wx0 * ty;
        gMass[base + dim + 1] += b0 * tx * ty;
        const baseZ = base + dimSq;
        gMass[baseZ] += b1 * wx0 * wy0;
        gMass[baseZ + 1] += b1 * tx * wy0;
        gMass[baseZ + dim] += b1 * wx0 * ty;
        gMass[baseZ + dim + 1] += b1 * tx * ty;
      }
    }

    // 2. Collect active lattice vertices at their exact regular world coordinates.
    let activeCount = 0;
    if (!is3D) {
      for (let iy = 0; iy < dim; iy++) {
        const py = originY + iy * cellH;
        const row = iy * dim;
        for (let ix = 0; ix < dim; ix++) {
          const c = row + ix;
          if (gMass[c] > 0) {
            gPosX[c] = originX + ix * cellW;
            gPosY[c] = py;
            gPosZ[c] = 0;
            gActive[activeCount++] = c;
          }
        }
      }
    } else {
      for (let iz = 0; iz < dim; iz++) {
        const pz = originZ + iz * cellD;
        const slice = iz * dimSq;
        for (let iy = 0; iy < dim; iy++) {
          const py = originY + iy * cellH;
          const row = slice + iy * dim;
          for (let ix = 0; ix < dim; ix++) {
            const c = row + ix;
            if (gMass[c] > 0) {
              gPosX[c] = originX + ix * cellW;
              gPosY[c] = py;
              gPosZ[c] = pz;
              gActive[activeCount++] = c;
            }
          }
        }
      }
    }

    // 3. Pairwise lattice repulsion with isotropic softening (exact Newton 3rd-law symmetry).
    const cellSize = Math.max(cellW, cellH, is3D ? cellD : 0);
    const softening = Math.max(24.0, cellSize * cellSize * 0.72);
    if (!is3D) {
      for (let ai = 0; ai < activeCount; ai++) {
        const a = gActive[ai];
        const ax = gPosX[a];
        const ay = gPosY[a];
        const ma = gMass[a];
        let afx = gFx[a];
        let afy = gFy[a];
        for (let bi = ai + 1; bi < activeCount; bi++) {
          const b = gActive[bi];
          const dx = ax - gPosX[b];
          const dy = ay - gPosY[b];
          const distSq = dx * dx + dy * dy + softening;
          const invDist = 1 / Math.sqrt(distSq);
          const factor = (repulsionStrength * invDist) / distSq;
          const fa = factor * gMass[b];
          const fb = factor * ma;
          afx += dx * fa;
          afy += dy * fa;
          gFx[b] -= dx * fb;
          gFy[b] -= dy * fb;
        }
        gFx[a] = afx;
        gFy[a] = afy;
      }
    } else {
      for (let ai = 0; ai < activeCount; ai++) {
        const a = gActive[ai];
        const ax = gPosX[a];
        const ay = gPosY[a];
        const az = gPosZ[a];
        const ma = gMass[a];
        let afx = gFx[a];
        let afy = gFy[a];
        let afz = gFz[a];
        for (let bi = ai + 1; bi < activeCount; bi++) {
          const b = gActive[bi];
          const dx = ax - gPosX[b];
          const dy = ay - gPosY[b];
          const dz = az - gPosZ[b];
          const distSq = dx * dx + dy * dy + dz * dz + softening;
          const invDist = 1 / Math.sqrt(distSq);
          const factor = (repulsionStrength * invDist) / distSq;
          const fa = factor * gMass[b];
          const fb = factor * ma;
          afx += dx * fa;
          afy += dy * fa;
          afz += dz * fa;
          gFx[b] -= dx * fb;
          gFy[b] -= dy * fb;
          gFz[b] -= dz * fb;
        }
        gFx[a] = afx;
        gFy[a] = afy;
        gFz[a] = afz;
      }
    }

    // 4. Cloud-in-Cell force interpolation back to every unpinned node.
    if (!is3D) {
      for (let i = 0; i < N; i++) {
        if (pinnedMask !== null && pinnedMask[i] === 1) {
          repX[i] = 0;
          repY[i] = 0;
          repZ[i] = 0;
          continue;
        }
        const base = nodeBase[i];
        const tx = nodeTx[i];
        const ty = nodeTy[i];
        const wx0 = 1 - tx;
        const wy0 = 1 - ty;
        const w00 = wx0 * wy0;
        const w10 = tx * wy0;
        const w01 = wx0 * ty;
        const w11 = tx * ty;
        const c10 = base + 1;
        const c01 = base + dim;
        const c11 = c01 + 1;

        repX[i] = w00 * gFx[base] + w10 * gFx[c10] + w01 * gFx[c01] + w11 * gFx[c11];
        repY[i] = w00 * gFy[base] + w10 * gFy[c10] + w01 * gFy[c01] + w11 * gFy[c11];
        repZ[i] = 0;
      }
    } else {
      for (let i = 0; i < N; i++) {
        if (pinnedMask !== null && pinnedMask[i] === 1) {
          repX[i] = 0;
          repY[i] = 0;
          repZ[i] = 0;
          continue;
        }
        const base = nodeBase[i];
        const tx = nodeTx[i];
        const ty = nodeTy[i];
        const tz = nodeTz[i];
        const wx0 = 1 - tx;
        const wy0 = 1 - ty;
        const wz0 = 1 - tz;
        const w000 = wx0 * wy0 * wz0;
        const w100 = tx * wy0 * wz0;
        const w010 = wx0 * ty * wz0;
        const w110 = tx * ty * wz0;
        const w001 = wx0 * wy0 * tz;
        const w101 = tx * wy0 * tz;
        const w011 = wx0 * ty * tz;
        const w111 = tx * ty * tz;

        const c100 = base + 1;
        const c010 = base + dim;
        const c110 = c010 + 1;
        const c001 = base + dimSq;
        const c101 = c001 + 1;
        const c011 = c001 + dim;
        const c111 = c011 + 1;

        repX[i] =
          w000 * gFx[base] +
          w100 * gFx[c100] +
          w010 * gFx[c010] +
          w110 * gFx[c110] +
          w001 * gFx[c001] +
          w101 * gFx[c101] +
          w011 * gFx[c011] +
          w111 * gFx[c111];
        repY[i] =
          w000 * gFy[base] +
          w100 * gFy[c100] +
          w010 * gFy[c010] +
          w110 * gFy[c110] +
          w001 * gFy[c001] +
          w101 * gFy[c101] +
          w011 * gFy[c011] +
          w111 * gFy[c111];
        repZ[i] =
          w000 * gFz[base] +
          w100 * gFz[c100] +
          w010 * gFz[c010] +
          w110 * gFz[c110] +
          w001 * gFz[c001] +
          w101 * gFz[c101] +
          w011 * gFz[c011] +
          w111 * gFz[c111];
      }
    }
  }
}
