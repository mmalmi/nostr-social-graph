import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "../ui/Avatar";
import { UserName } from "../ui/UserName";
import { FollowAvatarStrip } from "../ui/FollowAvatarStrip";
import { graphClient } from "../worker/graphClient";
import type { ProfileSummary } from "../worker/protocol";
import { fetchUserLiveFromRelays } from "../utils/liveNostr";
import { settingsStore } from "../utils/settings";

interface ProfileCardProps {
  pubKey: string;
  currentUser: string;
  signedInPubKey?: string | null;
  canWrite?: boolean;
  isSignedInFollowing?: boolean;
  followBusy?: boolean;
  followError?: string | null;
  onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  embedded?: boolean;
  onClose?: () => void;
  viewAsSelectedUser: () => void;
  onResetToDefault: () => void;
}

const ProfileCard: React.FC<ProfileCardProps> = ({
  pubKey,
  currentUser,
  signedInPubKey = null,
  canWrite = false,
  isSignedInFollowing = false,
  followBusy = false,
  followError = null,
  onToggleFollow,
  isDefaultRoot,
  graphVersion,
  ready,
  embedded = false,
  onClose,
  viewAsSelectedUser,
  onResetToDefault,
}) => {
  const normalizedPubKey = pubKey.toLowerCase();
  const cachedSummary = ready ? graphClient.getCachedProfileSummary(normalizedPubKey) : undefined;
  const [summary, setSummary] = useState<ProfileSummary | null>(() => cachedSummary ?? null);
  const [copied, setCopied] = useState(false);
  const [aboutExpanded, setAboutExpanded] = useState(false);
  const [aboutOverflows, setAboutOverflows] = useState(false);
  const aboutRef = useRef<HTMLDivElement | null>(null);

  // Use synchronous cached summary when switching between users so the card never flashes empty
  // or triggers redundant missing-profile lookups during the ~2ms worker round-trip.
  const activeSummary =
    summary !== null && summary.pubKey === normalizedPubKey
      ? summary
      : cachedSummary ?? null;
  const displaySummary = activeSummary ?? summary;
  const cardPubKey = displaySummary?.pubKey ?? normalizedPubKey;
  const summaryMatchesUser = activeSummary !== null;
  const missingFollows = summaryMatchesUser && activeSummary.followingCount === 0;

  const npub = useMemo(() => {
    try {
      return nip19.npubEncode(cardPubKey);
    } catch {
      return cardPubKey;
    }
  }, [cardPubKey]);

  useEffect(() => {
    setCopied(false);
    setAboutExpanded(false);
  }, [normalizedPubKey]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const cached = graphClient.getCachedProfileSummary(normalizedPubKey);
    if (cached) {
      setSummary(cached);
    }
    graphClient
      .getProfileSummary(normalizedPubKey)
      .then((res) => {
        if (!cancelled) setSummary(res);
      })
      .catch((err) => console.warn("Failed to load profile summary:", err));
    return () => {
      cancelled = true;
    };
  }, [normalizedPubKey, currentUser, graphVersion, ready]);

  // Keep profile header & bio synced immediately when live kind 0 arrives from anywhere
  useEffect(() => {
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey !== normalizedPubKey) return;
      setSummary((prev) => {
        if (!prev || prev.pubKey !== normalizedPubKey) return prev;
        return {
          ...prev,
          profile: {
            ...prev.profile,
            name: profile.name || prev.profile.name,
            nip05: profile.nip05 ?? prev.profile.nip05,
            picture: profile.picture ?? prev.profile.picture,
            about: profile.about ?? prev.profile.about,
            website: profile.website ?? prev.profile.website,
          },
        };
      });
    });
  }, [normalizedPubKey]);

  // Live kind 0 & kind 3 refresh from Nostr relays; force lookup if we don't have their follow list yet
  useEffect(() => {
    if (!ready || !summaryMatchesUser) return;
    if (!settingsStore.getState().relayGraphUpdates && !missingFollows) return;
    let cancelled = false;
    const stop = fetchUserLiveFromRelays(
      normalizedPubKey,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: async (event) => {
          await graphClient.applyEvents([event]);
          if (cancelled) return;
          const fresh = await graphClient.getProfileSummary(normalizedPubKey);
          if (!cancelled) {
            setSummary(fresh);
          }
        },
      },
      { force: missingFollows }
    );
    return () => {
      cancelled = true;
      stop();
    };
  }, [normalizedPubKey, ready, summaryMatchesUser, missingFollows]);

  const website = useMemo(() => {
    const raw = displaySummary?.profile.website?.trim();
    if (!raw) return null;
    try {
      const normalized =
        raw.startsWith("http://") || raw.startsWith("https://") ? raw : `https://${raw}`;
      return new URL(normalized).toString();
    } catch {
      return null;
    }
  }, [displaySummary?.profile.website]);

  const aboutRaw = useMemo(() => {
    const raw = displaySummary?.profile.about?.trim();
    return raw ? raw : "";
  }, [displaySummary?.profile.about]);

  const aboutCollapsed = useMemo(
    () => (aboutRaw ? aboutRaw.replace(/\s+/g, " ") : ""),
    [aboutRaw]
  );

  useLayoutEffect(() => {
    if (aboutExpanded) return;
    const el = aboutRef.current;
    if (!el || !aboutCollapsed) {
      setAboutOverflows(false);
      return;
    }
    setAboutOverflows(el.scrollHeight > el.clientHeight + 1 || aboutRaw.includes("\n"));
  }, [aboutCollapsed, aboutRaw, aboutExpanded]);

  const hasFollows = displaySummary !== null && displaySummary.followingCount > 0;
  const normalizedCurrentUser = currentUser.toLowerCase();
  const normalizedSignedIn = signedInPubKey?.toLowerCase() ?? null;
  const showFollowButton = Boolean(
    normalizedSignedIn && canWrite && onToggleFollow && cardPubKey !== normalizedSignedIn
  );
  const viewingAsSignedIn = !normalizedSignedIn || normalizedCurrentUser === normalizedSignedIn;
  const [followHovered, setFollowHovered] = useState(false);

  useEffect(() => {
    setFollowHovered(false);
  }, [normalizedPubKey, isSignedInFollowing]);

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
    <div
      className={
        embedded
          ? "flex flex-col gap-3 p-4"
          : "flex flex-col gap-4 p-5 rounded-2xl bg-base-100 border border-base-300/60 shadow-sm"
      }
    >
      <div className="flex flex-row gap-2.5 justify-between items-start min-h-[48px]">
        <div className="flex flex-row gap-3 items-center min-w-0">
          <Avatar
            width={48}
            pubKey={cardPubKey}
            name={displaySummary?.profile.name}
            nip05={displaySummary?.profile.nip05}
            picture={displaySummary?.profile.picture}
            distance={displaySummary?.distance}
            followedByFriendsCount={displaySummary?.followedByFriendsCount}
            lookupIfMissing={displaySummary !== null}
          />
          <div className="min-w-0">
            <div className="text-base sm:text-lg truncate">
              <UserName
                pubKey={cardPubKey}
                name={displaySummary?.profile.name}
                nip05={displaySummary?.profile.nip05}
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-slate-400"
                showTitle={true}
                lookupIfMissing={displaySummary !== null}
              />
            </div>
            <div className="text-xs text-slate-400 truncate min-h-[16px]">
              {displaySummary?.profile.nip05 || ""}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!showFollowButton && cardPubKey !== normalizedCurrentUser ? (
            <button
              type="button"
              disabled={!hasFollows}
              className={`inline-flex items-center justify-center gap-1.5 min-w-[74px] px-3 py-1.5 rounded-full border text-xs font-semibold backdrop-blur-md transition-colors ${
                hasFollows
                  ? "bg-violet-500/30 hover:bg-violet-500/40 border-violet-400/60 text-white cursor-pointer"
                  : "bg-slate-800/45 border-slate-700/55 text-slate-400 opacity-60 cursor-not-allowed"
              }`}
              onClick={viewAsSelectedUser}
              title={
                hasFollows
                  ? "View graph from this user's perspective (also refreshes follow list)"
                  : "No follow list found for this user"
              }
            >
              View as
            </button>
          ) : !showFollowButton && !isDefaultRoot ? (
            <button
              type="button"
              className="px-3 py-1.5 rounded-full bg-slate-800/65 hover:bg-slate-700/75 border border-slate-600/65 text-xs font-medium text-slate-200 backdrop-blur-md transition-colors cursor-pointer"
              onClick={onResetToDefault}
            >
              Reset
            </button>
          ) : null}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
              aria-label="Close profile"
              title="Close (Esc)"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Primary actions row when signed in with write access: Follow/Unfollow + View as */}
      {showFollowButton && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="profile-follow-btn"
              disabled={followBusy}
              onMouseEnter={() => setFollowHovered(true)}
              onMouseLeave={() => setFollowHovered(false)}
              onClick={() => onToggleFollow?.(cardPubKey, !isSignedInFollowing)}
              className={`inline-flex items-center justify-center gap-1.5 min-w-[92px] px-3.5 py-1.5 rounded-full border text-xs font-semibold backdrop-blur-md transition-colors disabled:opacity-60 cursor-pointer ${
                isSignedInFollowing
                  ? followHovered
                    ? "bg-rose-500/25 border-rose-400/60 text-rose-100"
                    : "bg-slate-800/75 border-slate-500/70 text-slate-100"
                  : "bg-violet-500/30 hover:bg-violet-500/40 border-violet-400/60 text-white"
              }`}
            >
              {followBusy ? (
                <span className="loading loading-spinner loading-xs" />
              ) : isSignedInFollowing ? (
                followHovered ? (
                  "Unfollow"
                ) : (
                  "Following"
                )
              ) : (
                "Follow"
              )}
            </button>

            {cardPubKey !== normalizedCurrentUser ? (
              <button
                type="button"
                disabled={!hasFollows}
                className={`inline-flex items-center justify-center gap-1.5 min-w-[74px] px-3 py-1.5 rounded-full border text-xs font-semibold backdrop-blur-md transition-colors ${
                  hasFollows
                    ? "bg-slate-800/70 hover:bg-slate-700/80 border-slate-600/65 text-slate-100 cursor-pointer"
                    : "bg-slate-800/45 border-slate-700/55 text-slate-400 opacity-60 cursor-not-allowed"
                }`}
                onClick={viewAsSelectedUser}
                title={
                  hasFollows
                    ? "View graph from this user's perspective"
                    : "No follow list found for this user"
                }
              >
                View as
              </button>
            ) : !isDefaultRoot ? (
              <button
                type="button"
                className="px-3 py-1.5 rounded-full bg-slate-800/65 hover:bg-slate-700/75 border border-slate-600/65 text-xs font-medium text-slate-200 backdrop-blur-md transition-colors cursor-pointer"
                onClick={onResetToDefault}
              >
                Reset view
              </button>
            ) : null}
          </div>
          {followError && (
            <div
              role="alert"
              className="rounded-xl bg-rose-500/15 border border-rose-400/40 px-2.5 py-1.5 text-[11px] text-rose-200"
            >
              {followError}
            </div>
          )}
        </div>
      )}

      {/* Constant-height profile bio & website slot to eliminate layout shift across users */}
      <div data-testid="profile-about-box" className="flex flex-col gap-1">
        <div
          ref={aboutRef}
          className={`text-xs leading-[19px] text-slate-300/90 break-words [overflow-wrap:anywhere] ${
            aboutExpanded
              ? "min-h-[57px] max-h-[240px] overflow-y-auto whitespace-pre-wrap pr-0.5"
              : "h-[57px] overflow-hidden line-clamp-3"
          }`}
        >
          {aboutExpanded ? (
            <>
              {aboutRaw.slice(0, 1500)}
              {aboutRaw.length > 1500 && "…"}
            </>
          ) : (
            aboutCollapsed
          )}
        </div>
        <div className="h-[18px] flex items-center justify-between gap-2 text-xs">
          <div className="min-w-0 truncate">
            {website && (
              <a
                className="link link-hover text-violet-300"
                href={website}
                target="_blank"
                rel="noopener noreferrer"
              >
                {website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </a>
            )}
          </div>
          {(aboutOverflows || aboutExpanded) && (
            <button
              type="button"
              data-testid="profile-about-toggle"
              onClick={() => setAboutExpanded((v) => !v)}
              className="shrink-0 text-[11px] font-medium text-violet-300 hover:text-violet-200 transition-colors cursor-pointer"
            >
              {aboutExpanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      </div>

      {displaySummary ? (
        <>
          {/* Compact relationship & distance badges */}
          <div className="flex flex-row flex-wrap gap-1.5 items-center min-h-[24px]">
            {displaySummary.distance < 1000 ? (
              <div className="px-2.5 py-0.5 rounded-full bg-slate-800/65 border border-slate-700/70 text-[11px] text-slate-200">
                Distance: <b className="text-white">{displaySummary.distance}°</b>
              </div>
            ) : (
              <div className="px-2.5 py-0.5 rounded-full bg-slate-800/55 border border-slate-700/60 text-[11px] text-slate-400">
                Outside follow graph
              </div>
            )}
            {!viewingAsSignedIn && normalizedSignedIn && cardPubKey !== normalizedSignedIn && isSignedInFollowing && (
              <div className="px-2.5 py-0.5 rounded-full bg-sky-500/20 border border-sky-400/45 text-[11px] font-medium text-sky-200">
                → You follow
              </div>
            )}
            {viewingAsSignedIn &&
            displaySummary.pubKey !== normalizedCurrentUser &&
            displaySummary.isFollowedByRoot &&
            displaySummary.isFollowingRoot ? (
              <div className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-[11px] font-medium text-emerald-200">
                ↔ Mutual follow
              </div>
            ) : viewingAsSignedIn &&
              displaySummary.pubKey !== normalizedCurrentUser &&
              displaySummary.isFollowedByRoot ? (
              <div className="px-2.5 py-0.5 rounded-full bg-sky-500/20 border border-sky-400/45 text-[11px] font-medium text-sky-200">
                → You follow
              </div>
            ) : viewingAsSignedIn && displaySummary.isFollowingRoot ? (
              <div className="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/45 text-[11px] font-medium text-amber-200">
                ← Follows you
              </div>
            ) : null}
            {displaySummary.isMutedByRoot ? (
              <div className="px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/45 text-[11px] font-medium text-rose-200">
                Muted by you
              </div>
            ) : displaySummary.isOvermuted ? (
              <div className="px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/45 text-[11px] font-medium text-rose-200">
                Overmuted
              </div>
            ) : null}
            {displaySummary.mutedByCount > 0 && (
              <div className="px-2.5 py-0.5 rounded-full bg-slate-800/55 border border-slate-700/60 text-[11px] text-slate-400">
                Muted by {displaySummary.mutedByCount.toLocaleString()}
              </div>
            )}
            {displaySummary.mutedByFriendsCount > 0 && (
              <div className="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/45 text-[11px] text-amber-200">
                Muted by {displaySummary.mutedByFriendsCount} of your follows
              </div>
            )}
          </div>

          {/* Infinite horizontal-scrollable Following & Known followers strips (with counts preserved) */}
          <div className="flex flex-col gap-2.5 pt-1 border-t border-slate-800/75">
            <FollowAvatarStrip
              pubKey={displaySummary.pubKey}
              relation="following"
              label="Following"
              totalCount={displaySummary.followingCount}
              graphVersion={graphVersion}
              ready={ready}
            />
            <FollowAvatarStrip
              pubKey={displaySummary.pubKey}
              relation="followers"
              label="Known followers"
              totalCount={displaySummary.followerCount}
              graphVersion={graphVersion}
              ready={ready}
            />
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-3 min-h-[168px]">
          <div className="flex gap-2">
            <div className="skeleton h-6 w-28 rounded-full" />
            <div className="skeleton h-6 w-36 rounded-full" />
          </div>
          <div className="skeleton h-12 w-full rounded-xl" />
          <div className="skeleton h-12 w-full rounded-xl" />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/75">
        <a
          href={`https://social.iris.to/${npub}`}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-violet-500/20 hover:bg-violet-500/30 border border-violet-400/40 text-xs font-medium text-violet-200 transition-colors"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Open on Iris</span>
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            className="w-3.5 h-3.5 shrink-0"
            aria-hidden="true"
          >
            <path
              fillRule="evenodd"
              d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
              clipRule="evenodd"
            />
          </svg>
        </a>
        <button
          type="button"
          onClick={copyNpub}
          title={`Copy ${npub}`}
          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800/65 hover:bg-slate-700/75 border border-slate-700/65 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
        >
          <span className="inline-grid">
            <span className={`col-start-1 row-start-1 ${copied ? "invisible" : ""}`}>
              Copy ID
            </span>
            <span className={`col-start-1 row-start-1 text-center ${copied ? "" : "invisible"}`}>
              Copied
            </span>
          </span>
          {copied ? (
            <svg
              viewBox="0 0 20 20"
              fill="currentColor"
              className="w-3.5 h-3.5 text-emerald-400 shrink-0"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
          ) : (
            <svg
              viewBox="0 0 20 20"
              fill="currentColor"
              className="w-3.5 h-3.5 opacity-65 shrink-0"
              aria-hidden="true"
            >
              <path d="M7 3.5A1.5 1.5 0 018.5 2h6A1.5 1.5 0 0116 3.5v8a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 017 11.5v-8z" />
              <path d="M4.5 6A1.5 1.5 0 003 7.5v8A1.5 1.5 0 004.5 17h6a1.5 1.5 0 001.5-1.5V14h-1.5v1.5h-6v-8H6V6H4.5z" />
            </svg>
          )}
        </button>
      </div>
    </div>
  );
};

export default ProfileCard;
