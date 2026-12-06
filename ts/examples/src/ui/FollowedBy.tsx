import React, { Fragment } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { AvatarGroup } from "./AvatarGroup";
import { Badge } from "./Badge";
import { UserName } from "./UserName";
import type { ProfileEntry } from "../worker/protocol";

const MAX_DISPLAY = 3;

export default function FollowedBy({
  distance,
  followedByFriendsCount,
  followedByFriends,
}: {
  distance: number;
  followedByFriendsCount: number;
  followedByFriends: ProfileEntry[];
}) {
  const sample = followedByFriends.slice(0, MAX_DISPLAY);

  if (followedByFriendsCount === 0) {
    if (distance >= 1000) {
      return <div className="text-xs text-slate-400">Outside current follow graph</div>;
    }
    return null;
  }

  return (
    <div className="flex flex-row items-center flex-wrap gap-2 text-xs sm:text-sm text-slate-400">
      <Badge distance={distance} followedByFriendsCount={followedByFriendsCount} />
      {sample.length > 0 && <AvatarGroup profiles={sample} avatarWidth={22} />}
      <div>
        <span className="mr-1">Followed by</span>
        {sample.map((p, idx) => (
          <Fragment key={p.pubKey}>
            <Link
              to={`/${nip19.npubEncode(p.pubKey)}`}
              className="hover:underline"
            >
              <UserName
                pubKey={p.pubKey}
                name={p.name}
                nip05={p.nip05}
                realClassName="font-medium text-slate-100"
                placeholderClassName="italic font-normal text-slate-400"
              />
            </Link>
            {idx < sample.length - 1 && ", "}
          </Fragment>
        ))}
        {followedByFriendsCount > sample.length && (
          <span>
            {" "}
            and {(followedByFriendsCount - sample.length).toLocaleString()} other
            {followedByFriendsCount - sample.length === 1 ? "" : "s"} you follow
          </span>
        )}
      </div>
    </div>
  );
}
