export type SocialDistanceIndicator =
  | { kind: "checkmark"; tone: "blue" | "gold" | "gray"; color: string }
  | { kind: "number"; distance: number; label: string }
  | { kind: "none" };

export const SOCIAL_BADGE_COLORS = {
  blue: "#0a84ff",
  gold: "#d4a017",
  gray: "#8e8e93",
} as const;

export function getSocialDistanceIndicator(
  distance: number | undefined,
  followedByFriendsCount = 0
): SocialDistanceIndicator {
  if (typeof distance !== "number" || !Number.isFinite(distance) || distance < 0 || distance >= 1000) {
    return { kind: "none" };
  }
  const d = Math.trunc(distance);
  if (d === 0 || d === 1) {
    return { kind: "checkmark", tone: "blue", color: SOCIAL_BADGE_COLORS.blue };
  }
  if (d === 2) {
    const tone = followedByFriendsCount > 10 ? "gold" : "gray";
    return { kind: "checkmark", tone, color: SOCIAL_BADGE_COLORS[tone] };
  }
  return { kind: "number", distance: d, label: `${d}°` };
}

export function formatDistanceTooltip(distance: number, followedByFriendsCount = 0): string {
  if (distance === 0) return "Viewing as (0°)";
  if (distance === 1) return "Following (1°)";
  if (distance === 2) {
    return followedByFriendsCount > 0
      ? `Followed by ${followedByFriendsCount} of your follows (2°)`
      : "Followed by friends (2°)";
  }
  if (distance < 1000) return `Distance ${distance}°`;
  return "Outside follow graph";
}

export function formatProfileDistanceLabel(
  distance: number,
  followedByFriendsCount = 0,
  viewingAsSignedIn = true
): string | null {
  if (!Number.isFinite(distance) || distance < 0) return null;
  const d = Math.trunc(distance);
  if (d === 0) return viewingAsSignedIn ? "You" : "Viewing as";
  if (d === 1) return viewingAsSignedIn ? "Following" : "Followed in this view";
  if (d === 2) {
    if (followedByFriendsCount > 0) {
      const noun = followedByFriendsCount === 1 ? "person" : "people";
      return viewingAsSignedIn
        ? `Followed by ${followedByFriendsCount.toLocaleString()} ${noun} you follow`
        : `Followed by ${followedByFriendsCount.toLocaleString()} ${noun} in this view`;
    }
    return viewingAsSignedIn ? "Followed by people you follow" : "Followed in this view";
  }
  return null;
}

export function shouldShowDistancePill(distance: number | undefined): boolean {
  return typeof distance === "number" && Number.isFinite(distance) && distance >= 0 && distance < 1000;
}
