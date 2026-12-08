import { describe, expect, it } from "vitest";
import { GridRepulsionSolver } from "../examples/src/graph/gridRepulsion";

describe("GridRepulsionSolver (CIC Particle-Mesh)", () => {
  it("produces continuous forces across grid boundaries with zero self-force and momentum conservation", () => {
    const solver = new GridRepulsionSolver();

    // Build a smooth Gaussian-like dense cloud plus a probe transect across multiple 32x32 cell seams.
    const cloudN = 6000;
    const probeN = 200;
    const N = cloudN + probeN;
    const posX = new Float32Array(N);
    const posY = new Float32Array(N);
    const posZ = new Float32Array(N);
    const nodeWeight = new Float32Array(N);
    const repX = new Float32Array(N);
    const repY = new Float32Array(N);
    const repZ = new Float32Array(N);

    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < cloudN; i++) {
      const r = 420 * Math.sqrt((i + 0.5) / cloudN);
      const a = goldenAngle * i;
      posX[i] = Math.cos(a) * r;
      posY[i] = Math.sin(a) * r;
      nodeWeight[i] = 1.0;
    }
    // Nearly massless probes swept smoothly across x in [-300, 300] at y = 0 (crossing ~22 cell edges).
    for (let p = 0; p < probeN; p++) {
      const idx = cloudN + p;
      posX[idx] = -300 + (600 * p) / (probeN - 1);
      posY[idx] = 0;
      nodeWeight[idx] = 1e-6;
    }

    solver.compute({
      nodeCount: N,
      is3D: false,
      repulsionStrength: 160,
      phase: 0,
      posX,
      posY,
      posZ,
      nodeWeight,
      pinnedMask: null,
      repX,
      repY,
      repZ,
    });

    // 1. Total weighted momentum must cancel to ~0 (Newton's 3rd law).
    let netX = 0;
    let netY = 0;
    let sumAbsX = 0;
    for (let i = 0; i < N; i++) {
      netX += nodeWeight[i] * repX[i];
      netY += nodeWeight[i] * repY[i];
      sumAbsX += nodeWeight[i] * Math.abs(repX[i]);
    }
    expect(sumAbsX).toBeGreaterThan(0);
    expect(Math.abs(netX) / sumAbsX).toBeLessThan(1e-5);
    expect(Math.abs(netY) / sumAbsX).toBeLessThan(1e-5);

    // 2. Along the transect across a radial disk, repX must be smoothly monotonic (outward)
    //    with NO sawtooth jumps or sign flips at grid cell boundaries.
    let maxStepJump = 0;
    let maxForce = 0;
    let inwardFlips = 0;
    for (let p = 0; p < probeN; p++) {
      const fx = repX[cloudN + p];
      const x = posX[cloudN + p];
      if (Math.abs(fx) > maxForce) maxForce = Math.abs(fx);
      // Outside the tiny center region |x| > 25, force must point strictly outward (same sign as x).
      if (Math.abs(x) > 25 && fx * x <= 0) {
        inwardFlips++;
      }
      if (p > 0) {
        const jump = Math.abs(fx - repX[cloudN + p - 1]);
        if (jump > maxStepJump) maxStepJump = jump;
      }
    }
    expect(inwardFlips).toBe(0);
    // Smooth step change over 3px probe spacing must be tiny relative to peak force.
    expect(maxStepJump / maxForce).toBeLessThan(0.08);
  });

  it("produces no periodic grid-seam clustering when settling a dense 12k cluster in 2D", () => {
    const solver = new GridRepulsionSolver();
    const N = 12_000;
    const posX = new Float32Array(N);
    const posY = new Float32Array(N);
    const posZ = new Float32Array(N);
    const velX = new Float32Array(N);
    const velY = new Float32Array(N);
    const nodeWeight = new Float32Array(N).fill(1.0);
    const repX = new Float32Array(N);
    const repY = new Float32Array(N);
    const repZ = new Float32Array(N);

    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < N; i++) {
      const r = 380 * Math.sqrt((i + 0.5) / N);
      const a = goldenAngle * i;
      posX[i] = Math.cos(a) * r;
      posY[i] = Math.sin(a) * r;
    }

    // Run 40 physics steps matching layoutWorker pre-settle (repulsion + light radial cohesion).
    let alpha = 1.0;
    for (let t = 0; t < 40; t++) {
      solver.compute({
        nodeCount: N,
        is3D: false,
        repulsionStrength: 160,
        phase: t,
        posX,
        posY,
        posZ,
        nodeWeight,
        pinnedMask: null,
        repX,
        repY,
        repZ,
      });
      for (let i = 0; i < N; i++) {
        velX[i] = (velX[i] + (repX[i] - posX[i] * 0.032) * alpha) * 0.76;
        velY[i] = (velY[i] + (repY[i] - posY[i] * 0.032) * alpha) * 0.76;
        posX[i] += velX[i];
        posY[i] += velY[i];
      }
      alpha *= 0.922;
    }

    // Measure interior 1D density profile across x in [-200, 200] in 64 fine bins (~2 bins per grid cell).
    // Grid-seam pileups create sharp alternating high/low bin spikes (adjacent bin ratio >> 1.4).
    const bins = new Int32Array(64);
    for (let i = 0; i < N; i++) {
      if (Math.abs(posY[i]) > 180) continue;
      const x = posX[i];
      if (x < -200 || x >= 200) continue;
      const b = Math.floor(((x + 200) / 400) * 64);
      if (b >= 0 && b < 64) bins[b]++;
    }

    // Compute normalized high-frequency bin-to-bin roughness (normalized second difference)
    // vs smooth parabolic/disk profile: grid ridges cause huge oscillation energy!
    let mean = 0;
    for (let b = 0; b < 64; b++) mean += bins[b];
    mean /= 64;
    expect(mean).toBeGreaterThan(20);

    let oscEnergy = 0;
    for (let b = 1; b < 63; b++) {
      const lap = bins[b] - 0.5 * (bins[b - 1] + bins[b + 1]);
      oscEnergy += lap * lap;
    }
    const rmsOscRatio = Math.sqrt(oscEnergy / 62) / mean;
    expect(rmsOscRatio).toBeLessThan(0.16);
  });

  it("supports 3D trilinear mode and respects pinnedMask strictly", () => {
    const solver = new GridRepulsionSolver();
    const N = 200;
    const posX = new Float32Array(N);
    const posY = new Float32Array(N);
    const posZ = new Float32Array(N);
    const nodeWeight = new Float32Array(N).fill(1.0);
    const pinnedMask = new Uint8Array(N);
    const repX = new Float32Array(N);
    const repY = new Float32Array(N);
    const repZ = new Float32Array(N);

    for (let i = 0; i < N; i++) {
      posX[i] = Math.cos(i * 1.7) * (50 + i);
      posY[i] = Math.sin(i * 2.3) * (50 + i);
      posZ[i] = Math.cos(i * 0.9) * (50 + i);
      if (i % 4 === 0) pinnedMask[i] = 1;
    }

    solver.compute({
      nodeCount: N,
      is3D: true,
      repulsionStrength: 185,
      phase: 3,
      posX,
      posY,
      posZ,
      nodeWeight,
      pinnedMask,
      repX,
      repY,
      repZ,
    });

    let unpinnedNonZero = 0;
    for (let i = 0; i < N; i++) {
      expect(Number.isFinite(repX[i])).toBe(true);
      expect(Number.isFinite(repY[i])).toBe(true);
      expect(Number.isFinite(repZ[i])).toBe(true);
      if (pinnedMask[i] === 1) {
        expect(repX[i]).toBe(0);
        expect(repY[i]).toBe(0);
        expect(repZ[i]).toBe(0);
      } else if (Math.hypot(repX[i], repY[i], repZ[i]) > 0) {
        unpinnedNonZero++;
      }
    }
    expect(unpinnedNonZero).toBeGreaterThan(100);
  });
});
