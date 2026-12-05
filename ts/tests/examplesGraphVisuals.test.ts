import { describe, expect, it } from "vitest";
import {
  formatDisplayName,
  hasRealDisplayName,
  resolveDisplayName,
} from "../examples/src/utils/coolName";
import {
  CLUSTER_PALETTE_RGB,
  computeFollowerStarSize,
  shadeColorByDistance,
} from "../examples/src/graph/palette";

const SAMPLE_PUBKEY =
  "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";

describe("placeholder display name resolution", () => {
  it("recognizes explicit names and non-underscore nip05 handles as real", () => {
    expect(hasRealDisplayName("Sirius", undefined)).toBe(true);
    expect(hasRealDisplayName("  Martti  ", undefined)).toBe(true);
    expect(hasRealDisplayName("", "alice@example.com")).toBe(true);

    expect(resolveDisplayName("Sirius", SAMPLE_PUBKEY)).toEqual({
      text: "Sirius",
      isPlaceholder: false,
    });
    expect(resolveDisplayName("", SAMPLE_PUBKEY, "alice@example.com")).toEqual({
      text: "alice",
      isPlaceholder: false,
    });
  });

  it("marks coolName fallbacks (missing name and blank or _@ nip05) as placeholders", () => {
    expect(hasRealDisplayName("", undefined)).toBe(false);
    expect(hasRealDisplayName("   ", "_@example.com")).toBe(false);
    expect(hasRealDisplayName(undefined, "@example.com")).toBe(false);

    const resolved = resolveDisplayName("", SAMPLE_PUBKEY, "_@iris.to");
    expect(resolved.isPlaceholder).toBe(true);
    expect(resolved.text).toBe(formatDisplayName("", SAMPLE_PUBKEY, "_@iris.to"));
    expect(resolved.text.length).toBeGreaterThan(3);
  });
});

describe("follower-based star sizing", () => {
  it("scales monotonically with follower count with a strong visual dynamic range", () => {
    const counts = [0, 5, 25, 100, 1000, 10000, 100000, 200000];
    const sizes = counts.map((c) => computeFollowerStarSize(c, false, 200000));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]).toBeGreaterThan(sizes[i - 1]);
    }
    expect(sizes[sizes.length - 1] / sizes[0]).toBeGreaterThan(7);
  });

  it("gives root a prominent minimum size even when follower count is low", () => {
    const rootLow = computeFollowerStarSize(3, true, 150000);
    const leafLow = computeFollowerStarSize(3, false, 150000);
    expect(rootLow).toBeGreaterThanOrEqual(12.5);
    expect(rootLow).toBeGreaterThan(leafLow * 4);
  });

  it("scales hubs up cleanly on small graphs whose max follower count is modest", () => {
    const smallGraphHub = computeFollowerStarSize(200, false, 200);
    const largeGraphSameCount = computeFollowerStarSize(200, false, 200000);
    expect(smallGraphHub).toBeGreaterThan(largeGraphSameCount * 2);
  });
});

describe("distance-modulated cluster coloring", () => {
  const luminance = ([r, g, b]: [number, number, number]) =>
    0.299 * r + 0.587 * g + 0.114 * b;

  it("brightens 1° direct follows and deepens 3°–4°+ outer rings relative to 2°", () => {
    for (const base of CLUSTER_PALETTE_RGB) {
      const d1 = shadeColorByDistance(base, 1);
      const d2 = shadeColorByDistance(base, 2);
      const d3 = shadeColorByDistance(base, 3);
      const d4 = shadeColorByDistance(base, 4);

      expect(d2).toEqual(base);
      expect(luminance(d1)).toBeGreaterThan(luminance(d2));
      expect(luminance(d2)).toBeGreaterThan(luminance(d3));
      expect(luminance(d3)).toBeGreaterThan(luminance(d4));
      for (const c of [...d1, ...d2, ...d3, ...d4]) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
  });
});
