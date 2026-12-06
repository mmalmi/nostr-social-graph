import React from "react";
import { CheckMarkIcon } from "./Icons";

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
