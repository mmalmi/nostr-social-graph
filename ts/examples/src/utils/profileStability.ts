import type { ExploreBucket, ProfileEntry, ProfileSummary } from "../worker/protocol";

const EXPLORE_PLUS_BUCKET_DISTANCE = 10;

/**
 * Synchronously derive root follow-distance buckets (`samples: []`) from the worker's
 * already-delivered `sizeByDistance` map so root ProfileCards render distance strips on
 * Frame 0 instead of flashing a temporary Following strip and shifting the feed down.
 */
export function deriveExploreBucketsFromSizeByDistance(
  sizeByDistance: Readonly<Record<number, number>> | null | undefined
): ExploreBucket[] {
  if (!sizeByDistance) return [];
  const allDistances = Object.keys(sizeByDistance)
    .map(Number)
    .filter((d) => Number.isFinite(d) && d >= 0 && (sizeByDistance[d] ?? 0) > 0)
    .sort((a, b) => a - b);

  const buckets: ExploreBucket[] = [];
  for (const d of allDistances) {
    if (d >= EXPLORE_PLUS_BUCKET_DISTANCE) continue;
    buckets.push({
      distance: d,
      count: sizeByDistance[d] ?? 0,
      samples: [],
    });
  }

  let count10Plus = 0;
  for (const d of allDistances) {
    if (d >= EXPLORE_PLUS_BUCKET_DISTANCE) {
      count10Plus += sizeByDistance[d] ?? 0;
    }
  }
  if (count10Plus > 0) {
    buckets.push({
      distance: EXPLORE_PLUS_BUCKET_DISTANCE,
      andAbove: true,
      count: count10Plus,
      samples: [],
    });
  }

  return buckets;
}

export function areExploreBucketsEqual(
  a: readonly ExploreBucket[] | null | undefined,
  b: readonly ExploreBucket[] | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ba = a[i];
    const bb = b[i];
    if (
      ba.distance !== bb.distance ||
      Boolean(ba.andAbove) !== Boolean(bb.andAbove) ||
      ba.count !== bb.count
    ) {
      return false;
    }
  }
  return true;
}

function areProfileEntriesEqual(a: ProfileEntry, b: ProfileEntry): boolean {
  return (
    a.pubKey === b.pubKey &&
    a.name === b.name &&
    a.nip05 === b.nip05 &&
    a.picture === b.picture &&
    a.about === b.about &&
    a.website === b.website
  );
}

/**
 * Shallow-value equality for ProfileSummary so periodic background `statusVersion`
 * increments from unrelated live kind-3 events don't needlessly replace reactive objects.
 */
export function areProfileSummariesEqual(
  a: ProfileSummary | null | undefined,
  b: ProfileSummary | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pubKey === b.pubKey &&
    a.distance === b.distance &&
    a.followingCount === b.followingCount &&
    a.followerCount === b.followerCount &&
    a.mutedCount === b.mutedCount &&
    a.mutedByCount === b.mutedByCount &&
    a.isFollowingRoot === b.isFollowingRoot &&
    a.isFollowedByRoot === b.isFollowedByRoot &&
    a.isMutedByRoot === b.isMutedByRoot &&
    a.isOvermuted === b.isOvermuted &&
    a.followedByFriendsCount === b.followedByFriendsCount &&
    a.mutedByFriendsCount === b.mutedByFriendsCount &&
    areProfileEntriesEqual(a.profile, b.profile)
  );
}
