import { describe, expect, it } from "vitest";
import type { ExploreBucket, ProfileSummary } from "../examples/src/worker/protocol";
import {
  areExploreBucketsEqual,
  areProfileSummariesEqual,
  deriveExploreBucketsFromSizeByDistance,
} from "../examples/src/utils/profileStability";

function makeSummary(overrides: Partial<ProfileSummary> = {}): ProfileSummary {
  return {
    pubKey: "a".repeat(64),
    distance: 2,
    followingCount: 120,
    followerCount: 840,
    mutedCount: 3,
    mutedByCount: 1,
    isFollowingRoot: false,
    isFollowedByRoot: false,
    isMutedByRoot: false,
    isOvermuted: false,
    followedByFriendsCount: 14,
    mutedByFriendsCount: 0,
    profile: {
      pubKey: "a".repeat(64),
      name: "Alice",
      nip05: "alice@example.com",
      picture: "https://example.com/a.png",
      about: "Hello world",
      website: "https://example.com",
    },
    ...overrides,
  };
}

describe("profileStability", () => {
  it("derives sorted explore buckets from sizeByDistance and collapses 10+ into an andAbove bucket", () => {
    expect(deriveExploreBucketsFromSizeByDistance(null)).toEqual([]);
    expect(deriveExploreBucketsFromSizeByDistance(undefined)).toEqual([]);

    const buckets = deriveExploreBucketsFromSizeByDistance({
      0: 1,
      1: 412,
      2: 25_000,
      3: 0,
      4: 500,
      10: 12,
      11: 8,
      15: 5,
    });

    expect(buckets).toEqual([
      { distance: 0, count: 1, samples: [] },
      { distance: 1, count: 412, samples: [] },
      { distance: 2, count: 25_000, samples: [] },
      { distance: 4, count: 500, samples: [] },
      { distance: 10, andAbove: true, count: 25, samples: [] },
    ]);
  });

  it("compares explore buckets by distance, andAbove, and count without sample churn", () => {
    const a: ExploreBucket[] = [
      { distance: 1, count: 10, samples: [] },
      { distance: 10, andAbove: true, count: 5, samples: [] },
    ];
    const b: ExploreBucket[] = [
      {
        distance: 1,
        count: 10,
        samples: [{ pubKey: "b".repeat(64), name: "Bob", distance: 1, followedByFriendsCount: 0 }],
      },
      { distance: 10, andAbove: true, count: 5, samples: [] },
    ];
    expect(areExploreBucketsEqual(a, b)).toBe(true);
    expect(areExploreBucketsEqual(a, [{ distance: 1, count: 11, samples: [] }])).toBe(false);
    expect(
      areExploreBucketsEqual(a, [
        { distance: 1, count: 10, samples: [] },
        { distance: 10, andAbove: false, count: 5, samples: [] },
      ])
    ).toBe(false);
    expect(areExploreBucketsEqual(null, null)).toBe(true);
    expect(areExploreBucketsEqual(a, null)).toBe(false);
  });

  it("compares ProfileSummary values structurally so live ticks with unchanged fields do not churn", () => {
    const s1 = makeSummary();
    const s2 = makeSummary();
    expect(areProfileSummariesEqual(s1, s2)).toBe(true);
    expect(areProfileSummariesEqual(null, null)).toBe(true);
    expect(areProfileSummariesEqual(s1, null)).toBe(false);
    expect(areProfileSummariesEqual(s1, makeSummary({ followerCount: 841 }))).toBe(false);
    expect(areProfileSummariesEqual(s1, makeSummary({ distance: 1 }))).toBe(false);
    expect(
      areProfileSummariesEqual(
        s1,
        makeSummary({
          profile: { ...s1.profile, name: "Alice 2" },
        })
      )
    ).toBe(false);
  });
});
