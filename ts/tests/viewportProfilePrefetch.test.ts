import { describe, expect, it } from "vitest";
import {
  selectViewportMissingProfiles,
  shouldEagerlyFetchViewportProfiles,
  type ViewportMissingCandidate,
} from "../examples/src/graph/viewportProfilePrefetch";

const pk = (n: number) => n.toString(16).padStart(64, "0");

describe("viewportProfilePrefetch", () => {
  it("triggers eager lookup when spotlighted, few dots on screen, or zoomed close", () => {
    // Overview of 25k graph: do not spam relays
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 4000,
        zoomRatio: 1.0,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 2.0,
      })
    ).toBe(false);

    // Few dots visible on screen even at overview zoom
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 180,
        zoomRatio: 1.0,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 1.8,
      })
    ).toBe(true);

    // Zoomed close in 2D even in a dense cluster
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 900,
        zoomRatio: 2.1,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 3.1,
      })
    ).toBe(true);

    // 3D overview stays quiet, 3D close fly-in triggers eagerly
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 1200,
        zoomRatio: 1.0,
        is3D: true,
        spotlightActive: false,
        maxCandidateRawR: 2.5,
      })
    ).toBe(false);
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 1200,
        zoomRatio: 1.0,
        is3D: true,
        spotlightActive: false,
        maxCandidateRawR: 5.2,
      })
    ).toBe(true);

    // Spotlight always fetches missing neighbor profiles
    expect(
      shouldEagerlyFetchViewportProfiles({
        visibleCount: 0,
        zoomRatio: 1.0,
        is3D: false,
        spotlightActive: true,
        maxCandidateRawR: 0,
      })
    ).toBe(true);
  });

  it("prioritizes unnamed centered prominent nodes, skips already requested, and caps batch size", () => {
    const candidates: ViewportMissingCandidate[] = [
      {
        index: 1,
        pubKey: pk(1),
        missingName: false,
        missingPicture: true,
        rawScreenR: 4,
        followerCount: 100,
        distance: 2,
        centerDistSq: 0.2,
      },
      {
        index: 2,
        pubKey: pk(2),
        missingName: true,
        missingPicture: true,
        rawScreenR: 5,
        followerCount: 20,
        distance: 2,
        centerDistSq: 0.05,
      },
      {
        index: 3,
        pubKey: pk(3),
        missingName: true,
        missingPicture: true,
        rawScreenR: 2,
        followerCount: 5,
        distance: 3,
        centerDistSq: 1.4,
      },
      {
        index: 4,
        pubKey: pk(4),
        missingName: true,
        missingPicture: true,
        rawScreenR: 10,
        followerCount: 500,
        distance: 1,
        centerDistSq: 0.01,
      },
    ];

    const already = new Set<string>([pk(4)]);
    const batch = selectViewportMissingProfiles(candidates, already, 2);
    // Unnamed centered pk(2) ranks #1; centered prominent picture-only pk(1) ranks ahead of tiny corner pk(3)
    expect(batch).toEqual([pk(2), pk(1)]);

    // Including pk(4) ranks it first; all 4 missing profiles returned when capacity allows
    const all = selectViewportMissingProfiles(candidates, new Set(), 10);
    expect(all[0]).toBe(pk(4));
    expect(all[1]).toBe(pk(2));
    expect(all).toContain(pk(1));
    expect(all).toContain(pk(3));
  });
});
