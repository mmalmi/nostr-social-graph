import React, { useEffect, useMemo, useState } from "react";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "../ui/Avatar";
import FollowedBy from "../ui/FollowedBy";
import { formatDisplayName } from "../utils/coolName";
import { graphClient } from "../worker/graphClient";
import type { ProfileSummary } from "../worker/protocol";
import { fetchUserLiveFromRelays } from "../utils/liveNostr";

interface ProfileCardProps {
  pubKey: string;
  currentUser: string;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  viewAsSelectedUser: () => void;
  onResetToDefault: () => void;
}

const ProfileCard: React.FC<ProfileCardProps> = ({
  pubKey,
  currentUser,
  isDefaultRoot,
  graphVersion,
  ready,
  viewAsSelectedUser,
  onResetToDefault,
}) => {
  const [summary, setSummary] = useState<ProfileSummary | null>(null);
  const [copied, setCopied] = useState(false);

  const npub = useMemo(() => {
    try {
      return nip19.npubEncode(pubKey);
    } catch {
      return pubKey;
    }
  }, [pubKey]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    graphClient
      .getProfileSummary(pubKey)
      .then((res) => {
        if (!cancelled) setSummary(res);
      })
      .catch((err) => console.warn("Failed to load profile summary:", err));
    return () => {
      cancelled = true;
    };
  }, [pubKey, currentUser, graphVersion, ready]);

  // Lightweight live kind 0 & kind 3 refresh for the single viewed user
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const stop = fetchUserLiveFromRelays(pubKey, {
      onProfile: async (liveProfile) => {
        await graphClient.upsertProfile(liveProfile);
        if (cancelled) return;
        const fresh = await graphClient.getProfileSummary(pubKey);
        if (!cancelled) setSummary(fresh);
      },
      onListEvent: async (event) => {
        await graphClient.applyEvents([event]);
      },
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [pubKey, ready]);

  const website = useMemo(() => {
    const raw = summary?.profile.website?.trim();
    if (!raw) return null;
    try {
      const normalized = raw.startsWith("http://") || raw.startsWith("https://") ? raw : `https://${raw}`;
      return new URL(normalized).toString();
    } catch {
      return null;
    }
  }, [summary?.profile.website]);

  const displayName = formatDisplayName(summary?.profile.name, pubKey, summary?.profile.nip05);

  const copyNpub = async () => {
    try {
      await navigator.clipboard.writeText(npub);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex flex-col gap-4 p-5 rounded-2xl bg-base-100 border border-base-300/60 shadow-sm">
      <div className="flex flex-row gap-4 justify-between items-center flex-wrap">
        <div className="flex flex-row gap-3.5 items-center min-w-0">
          <Avatar
            width={52}
            pubKey={pubKey}
            name={summary?.profile.name}
            picture={summary?.profile.picture}
            distance={summary?.distance}
            followedByFriendsCount={summary?.followedByFriendsCount}
          />
          <div className="min-w-0">
            <div className="font-semibold text-lg truncate">{displayName}</div>
            {summary?.profile.nip05 && (
              <div className="text-xs text-base-content/55 truncate">
                {summary.profile.nip05}
              </div>
            )}
          </div>
        </div>
        {pubKey !== currentUser ? (
          <button
            type="button"
            className="btn btn-sm rounded-full btn-primary"
            onClick={viewAsSelectedUser}
          >
            View as
          </button>
        ) : !isDefaultRoot ? (
          <button
            type="button"
            className="btn btn-sm rounded-full btn-outline"
            onClick={onResetToDefault}
          >
            Reset to default
          </button>
        ) : null}
      </div>

      {summary ? (
        <>
          <FollowedBy
            distance={summary.distance}
            followedByFriendsCount={summary.followedByFriendsCount}
            followedByFriends={summary.followedByFriends}
          />

          <div className="flex flex-row flex-wrap gap-2 items-center">
            <div className="badge badge-neutral gap-1 py-3 px-3">
              Following: <b>{summary.followingCount.toLocaleString()}</b>
            </div>
            <div className="badge badge-neutral gap-1 py-3 px-3">
              Known followers: <b>{summary.followerCount.toLocaleString()}</b>
            </div>
            {summary.distance < 1000 && (
              <div className="badge badge-outline gap-1 py-3 px-3">
                Distance: <b>{summary.distance}</b>
              </div>
            )}
            {pubKey !== currentUser && summary.isFollowedByRoot && summary.isFollowingRoot ? (
              <div className="badge badge-success badge-sm py-2.5 gap-1">↔ Mutual follow</div>
            ) : pubKey !== currentUser && summary.isFollowedByRoot ? (
              <div className="badge badge-info badge-sm py-2.5 gap-1">→ You follow</div>
            ) : summary.isFollowingRoot ? (
              <div className="badge badge-warning badge-sm py-2.5 gap-1">← Follows you</div>
            ) : null}
            {summary.mutedByCount > 0 && (
              <div className="badge badge-ghost badge-sm py-2.5">
                Muted by {summary.mutedByCount.toLocaleString()}
              </div>
            )}
            {summary.mutedByFriendsCount > 0 && (
              <div className="badge badge-warning badge-sm py-2.5">
                Muted by {summary.mutedByFriendsCount} of your follows
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="flex gap-2">
          <div className="skeleton h-6 w-28 rounded-full" />
          <div className="skeleton h-6 w-36 rounded-full" />
        </div>
      )}

      <div className="flex flex-row flex-wrap gap-3 text-sm text-base-content/75">
        <span>View on:</span>
        <a href={`https://iris.to/${npub}`} className="link link-hover text-primary" target="_blank" rel="noopener noreferrer">
          Iris
        </a>
        <a href={`https://primal.net/p/${npub}`} className="link link-hover text-primary" target="_blank" rel="noopener noreferrer">
          Primal
        </a>
        <a href={`https://coracle.social/people/${npub}`} className="link link-hover text-primary" target="_blank" rel="noopener noreferrer">
          Coracle
        </a>
        <a href={`https://snort.social/${npub}`} className="link link-hover text-primary" target="_blank" rel="noopener noreferrer">
          Snort
        </a>
      </div>

      <div className="flex items-center gap-2 text-xs text-base-content/60">
        <code className="break-all select-all flex-1">{npub}</code>
        <button
          type="button"
          onClick={copyNpub}
          className="btn btn-ghost btn-xs shrink-0"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      {website && (
        <div className="text-xs break-all">
          <a
            className="link link-hover text-primary"
            href={website}
            target="_blank"
            rel="noopener noreferrer"
          >
            {website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
          </a>
        </div>
      )}

      {summary?.profile.about && (
        <div className="text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-base-content/85">
          {summary.profile.about.slice(0, 1500)}
          {summary.profile.about.length > 1500 && "…"}
        </div>
      )}
    </div>
  );
};

export default ProfileCard;
