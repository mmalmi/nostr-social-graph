import { describe, expect, it } from "vitest";
import {
  computeViewportPrefetchWaveBudget,
  selectViewportMissingProfiles,
  shouldEagerlyFetchViewportProfiles,
  type ViewportMissingCandidate,
} from "../examples/src/graph/viewportProfilePrefetch";
import {
  CHECKED_PROFILE_TTL_SEC,
  FastProfileStore,
} from "../examples/src/worker/profileIndex";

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

  it("allocates multi-wave drain budget for sparse/zoomed viewports while keeping dense views capped", () => {
    // Overview: 0 waves
    expect(
      computeViewportPrefetchWaveBudget({
        visibleCount: 4000,
        zoomRatio: 1.0,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 2.0,
      })
    ).toBe(0);

    // Few stars on screen (e.g. 120): drains across multiple waves (up to 7 * 40 = 280)
    expect(
      computeViewportPrefetchWaveBudget({
        visibleCount: 120,
        zoomRatio: 1.2,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 2.5,
      })
    ).toBeGreaterThanOrEqual(4);

    // Dense mid-zoom (900 stars at 2.0x): stays capped at 1 wave to avoid relay spam
    expect(
      computeViewportPrefetchWaveBudget({
        visibleCount: 900,
        zoomRatio: 2.0,
        is3D: false,
        spotlightActive: false,
        maxCandidateRawR: 3.0,
      })
    ).toBe(1);

    // Very close 3D stars: drains multiple waves
    expect(
      computeViewportPrefetchWaveBudget({
        visibleCount: 800,
        zoomRatio: 1.0,
        is3D: true,
        spotlightActive: false,
        maxCandidateRawR: 9.5,
      })
    ).toBeGreaterThanOrEqual(4);
  });

  it("persists live profiles and 24h checked state in FastProfileStore across reloads", () => {
    const store = new FastProfileStore();
    store.loadRows([[pk(1), "Starter Alice", "", ""]], "starter");

    // Picture-only upsert updates existing starter entry too
    expect(
      store.upsertLiveProfile({
        pubKey: pk(1),
        name: "",
        picture: "https://cdn.example.com/alice.png",
      })
    ).toBe(true);
    // Duplicate upsert reports no change
    expect(
      store.upsertLiveProfile({
        pubKey: pk(1),
        name: "",
        picture: "https://cdn.example.com/alice.png",
      })
    ).toBe(false);

    expect(
      store.upsertLiveProfile({
        pubKey: pk(2),
        name: "Live Bob",
        nip05: "bob@example.com",
        picture: "https://cdn.example.com/bob.png",
      })
    ).toBe(true);
    // Name-only live profile (user set no avatar) counts as cached/checked after reload too
    expect(
      store.upsertLiveProfile({
        pubKey: pk(4),
        name: "No-Avatar Carol",
      })
    ).toBe(true);

    const nowSec = 1_800_000_000;
    expect(store.markProfilesChecked([pk(2), pk(3)], nowSec)).toBe(true);
    expect(store.isProfileRecentlyChecked(pk(3), nowSec + 60)).toBe(true);

    const serialized = store.serializeLiveCache(nowSec + 60);
    expect(store.isProfileRecentlyChecked(pk(3), nowSec + CHECKED_PROFILE_TTL_SEC + 10)).toBe(false);

    const reloaded = new FastProfileStore();
    reloaded.loadRows([[pk(1), "Starter Alice", "", ""]], "starter");
    reloaded.hydrateLiveCache(serialized, nowSec + 60);

    expect(reloaded.getProfile(pk(1))?.picture).toBe("https://cdn.example.com/alice.png");
    expect(reloaded.getProfile(pk(2))).toMatchObject({
      pubKey: pk(2),
      name: "Live Bob",
      nip05: "bob@example.com",
      picture: "https://cdn.example.com/bob.png",
    });
    expect(reloaded.getProfile(pk(4))?.name).toBe("No-Avatar Carol");
    expect(reloaded.isProfileRecentlyChecked(pk(4), nowSec + 120)).toBe(true);
    expect(reloaded.isProfileRecentlyChecked(pk(2), nowSec + 120)).toBe(true);
    expect(reloaded.isProfileRecentlyChecked(pk(3), nowSec + 120)).toBe(true);
    expect(reloaded.isProfileRecentlyChecked(pk(3), nowSec + CHECKED_PROFILE_TTL_SEC + 10)).toBe(false);

    // Reloading starter/full rows preserves already-hydrated live overrides
    reloaded.loadRows([[pk(1), "Starter Alice", "", ""]], "full");
    expect(reloaded.getProfile(pk(1))?.picture).toBe("https://cdn.example.com/alice.png");
  });
});
