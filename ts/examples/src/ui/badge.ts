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

export function shouldShowDistancePill(distance: number): boolean {
  return distance >= 0 && distance < 1000;
}
