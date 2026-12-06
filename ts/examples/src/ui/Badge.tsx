import React from "react";
import { CheckMarkIcon } from "./Icons";
import { DISTANCE_PALETTE_CSS } from "../graph/palette";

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

export const DistancePill: React.FC<{
  distance: number;
  followedByFriendsCount?: number;
  testId?: string;
  className?: string;
}> = React.memo(({ distance, followedByFriendsCount = 0, testId, className = "" }) => (
  <span
    data-testid={testId}
    title={formatDistanceTooltip(distance, followedByFriendsCount)}
    className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full bg-slate-800/80 border border-slate-700/70 text-[10px] font-medium text-slate-200 tabular-nums ${className}`}
  >
    {distance < 1000 ? (
      <>
        <span
          className="inline-block w-1.5 h-1.5 rounded-full"
          style={{ backgroundColor: DISTANCE_PALETTE_CSS[Math.min(distance, 5)] }}
        />
        {distance}°
      </>
    ) : (
      <span className="text-slate-400">∞</span>
    )}
  </span>
));

export const Badge: React.FC<{
  distance?: number;
  followedByFriendsCount?: number;
  size?: number;
  className?: string;
}> = React.memo(({ distance = 1000, followedByFriendsCount = 0, size = 12, className = "" }) => {
  if (distance > 2) return null;

  let tooltip = "";
  let badgeClass = "bg-neutral";
  if (distance === 0) {
    tooltip = "Viewing as (distance 0)";
    badgeClass = "bg-violet-500";
  } else if (distance === 1) {
    tooltip = "Following (distance 1)";
    badgeClass = "bg-violet-500";
  } else if (distance === 2) {
    tooltip =
      followedByFriendsCount > 0
        ? `Followed by ${followedByFriendsCount} of your follows`
        : "Followed by friends (distance 2)";
    badgeClass = followedByFriendsCount > 10 ? "bg-amber-500" : "bg-neutral";
  }

  return (
    <span
      className={`inline-flex items-center justify-center rounded-full aspect-square p-[2px] text-white ${badgeClass} ${className}`}
      title={tooltip}
    >
      <CheckMarkIcon size={size} />
    </span>
  );
});
