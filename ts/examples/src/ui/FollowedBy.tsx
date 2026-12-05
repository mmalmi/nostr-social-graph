import React, { Fragment } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { AvatarGroup } from "./AvatarGroup";
import { Badge } from "./Badge";
import { resolveDisplayName } from "../utils/coolName";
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

  return (
    <div className="flex flex-row items-center flex-wrap gap-2 text-sm text-base-content/65">
      <Badge distance={distance} followedByFriendsCount={followedByFriendsCount} />
      {sample.length > 0 && <AvatarGroup profiles={sample} avatarWidth={22} />}
      {followedByFriendsCount > 0 ? (
        <div>
          <span className="mr-1">Followed by</span>
          {sample.map((p, idx) => {
            const resolved = resolveDisplayName(p.name, p.pubKey, p.nip05);
            return (
              <Fragment key={p.pubKey}>
                <Link
                  to={`/${nip19.npubEncode(p.pubKey)}`}
                  className={
                    resolved.isPlaceholder
                      ? "italic font-normal text-slate-400 hover:underline"
                      : "font-medium hover:underline text-slate-100"
                  }
                >
                  {resolved.text}
                </Link>
                {idx < sample.length - 1 && ", "}
              </Fragment>
            );
          })}
          {followedByFriendsCount > sample.length && (
            <span>
              {" "}
              and {(followedByFriendsCount - sample.length).toLocaleString()} other
              {followedByFriendsCount - sample.length === 1 ? "" : "s"} you follow
            </span>
          )}
        </div>
      ) : distance === 0 ? (
        <span>Current perspective root (distance 0)</span>
      ) : distance === 1 ? (
        <span>Directly followed (distance 1)</span>
      ) : distance < 1000 ? (
        <span>Follow distance {distance} from current root</span>
      ) : (
        <span>Outside current follow graph</span>
      )}
    </div>
  );
}
