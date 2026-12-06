import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import { Avatar } from "../ui/Avatar";
import MediaModal, { type MediaModalItem } from "../ui/MediaModal";
import { UserName } from "../ui/UserName";
import { ZapModal, type ZapModalTarget } from "../ui/ZapModal";
import { DistanceAvatarStrip, FollowAvatarStrip } from "../ui/FollowAvatarStrip";
import { UserPostsFeed, type FocusedPostRequest } from "../ui/UserPostsFeed";
import { graphClient } from "../worker/graphClient";
import type { ExploreBucket, ProfileSummary } from "../worker/protocol";
import { resolveDisplayName } from "../utils/coolName";
import { fetchUserLiveFromRelays } from "../utils/liveNostr";
import { settingsStore, useAppSettings } from "../utils/settings";

interface ProfileCardProps {
  pubKey: string;
  currentUser: string;
  signedInPubKey?: string | null;
  canWrite?: boolean;
  isSignedInFollowing?: boolean;
  followError?: string | null;
  onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
  onLikePost?: (
    target: NostrEvent,
    content?: string,
    emojiTag?: string[]
  ) => Promise<NostrEvent | null>;
  onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
  onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
  onRequireSignIn?: () => void;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  active?: boolean;
  embedded?: boolean;
  scrollBodyRef?: React.Ref<HTMLDivElement>;
  focusedPost?: FocusedPostRequest | null;
  onBack?: () => void;
  onClose?: () => void;
  onOpenThread?: (event: NostrEvent) => void;
  viewAsSelectedUser: () => void;
  onResetToDefault: () => void;
}

const PRIMARY_DISTANCE_MAX = 3;

function formatDegreeRange(buckets: ExploreBucket[]): string {
  const first = buckets[0];
  const last = buckets[buckets.length - 1];
  if (!first || !last) return "";
  const fmt = (b: ExploreBucket) => (b.andAbove ? `${b.distance}+` : `${b.distance}`);
  return buckets.length === 1 ? fmt(first) : `${fmt(first)}–${fmt(last)}`;
}

const ProfileCard: React.FC<ProfileCardProps> = ({
  pubKey,
  currentUser,
  signedInPubKey = null,
  canWrite = false,
  isSignedInFollowing = false,
  followError = null,
  onToggleFollow,
  onLikePost,
  onRepostPost,
  onReplyPost,
  onRequireSignIn,
  isDefaultRoot,
  graphVersion,
  ready,
  active = true,
  embedded = false,
  scrollBodyRef,
  focusedPost = null,
  onBack,
  onClose,
  onOpenThread,
  viewAsSelectedUser,
  onResetToDefault,
}) => {
  const settings = useAppSettings();
  const normalizedPubKey = pubKey.toLowerCase();
  const cachedSummary = ready ? graphClient.getCachedProfileSummary(normalizedPubKey) : undefined;
  const [summary, setSummary] = useState<ProfileSummary | null>(() => cachedSummary ?? null);
  const [copied, setCopied] = useState(false);
  const [aboutExpanded, setAboutExpanded] = useState(false);
  const [aboutOverflows, setAboutOverflows] = useState(false);
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [moreDegreesExpanded, setMoreDegreesExpanded] = useState(false);
  const [distanceState, setDistanceState] = useState<{
    root: string;
    buckets: ExploreBucket[];
  } | null>(() => {
    const root = currentUser.toLowerCase();
    if (!ready || normalizedPubKey !== root || graphClient.getStatus().root !== root) {
      return null;
    }
    const cached = graphClient.getCachedExploreSummary();
    return cached ? { root, buckets: cached } : null;
  });
  const aboutRef = useRef<HTMLDivElement | null>(null);
  const internalScrollRef = useRef<HTMLDivElement | null>(null);

  const setCombinedScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      internalScrollRef.current = node;
      if (typeof scrollBodyRef === "function") {
        scrollBodyRef(node);
      } else if (scrollBodyRef && "current" in scrollBodyRef) {
        (scrollBodyRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [scrollBodyRef]
  );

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

  const focusedPostRef = useRef<FocusedPostRequest | null>(focusedPost);
  focusedPostRef.current = focusedPost;

  useEffect(() => {
    setCopied(false);
    setAboutExpanded(false);
    setShuffleSeed(0);
    setMoreDegreesExpanded(false);
    if (focusedPostRef.current?.pubKey.toLowerCase() !== normalizedPubKey) {
      internalScrollRef.current?.scrollTo({ top: 0 });
    }
  }, [normalizedPubKey]);

  const normalizedCurrentUser = currentUser.toLowerCase();
  const isViewingAsUser = cardPubKey === normalizedCurrentUser;

  useEffect(() => {
    setShuffleSeed(0);
    setMoreDegreesExpanded(false);
  }, [normalizedCurrentUser]);

  useEffect(() => {
    if (!ready || !isViewingAsUser) return;
    // Wait until the worker root matches normalizedCurrentUser (setRoot bumps graphVersion).
    if (graphClient.getStatus().root !== normalizedCurrentUser) return;
    let cancelled = false;
    const cached = graphClient.getCachedExploreSummary();
    if (cached) {
      setDistanceState({ root: normalizedCurrentUser, buckets: cached });
    }
    graphClient
      .getExploreSummary(0, false)
      .then((buckets) => {
        if (!cancelled) {
          setDistanceState({ root: normalizedCurrentUser, buckets });
        }
      })
      .catch((err) => console.warn("Failed to load follow distances:", err));
    return () => {
      cancelled = true;
    };
  }, [ready, isViewingAsUser, normalizedCurrentUser, graphVersion]);

  const handleShuffle = useCallback(() => {
    setShuffleSeed((prev) => {
      const next = ((Math.random() * 0xffffffff) >>> 0) || 1;
      return next === prev ? ((prev + 1) >>> 0) || 1 : next;
    });
  }, []);

  const resolvedTitleName = resolveDisplayName(
    displaySummary?.profile.name,
    cardPubKey,
    displaySummary?.profile.nip05
  ).text;

  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    document.title = `${resolvedTitleName} - Nostr Social Graph`;
  }, [active, resolvedTitleName]);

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
  const normalizedSignedIn = signedInPubKey?.toLowerCase() ?? null;
  const showFollowButton = Boolean(
    normalizedSignedIn && canWrite && onToggleFollow && cardPubKey !== normalizedSignedIn
  );
  const viewingAsSignedIn = !normalizedSignedIn || normalizedCurrentUser === normalizedSignedIn;
  const [followHovered, setFollowHovered] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const [mediaModal, setMediaModal] = useState<{ items: MediaModalItem[]; index: number } | null>(
    null
  );
  const [zapTarget, setZapTarget] = useState<ZapModalTarget | null>(null);
  const [lastPaidZap, setLastPaidZap] = useState<{
    noteId: string;
    amountSats: number;
    seq: number;
  } | null>(null);
  const [shareMenuPos, setShareMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const shareTriggerRef = useRef<HTMLButtonElement | null>(null);
  const shareMenuRef = useRef<HTMLDivElement | null>(null);
  const linkCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const shareUrl = useMemo(() => {
    const base = import.meta.env.BASE_URL || "/";
    if (typeof window === "undefined") return `https://graph.iris.to/${npub}`;
    return new URL(`${base.replace(/\/?$/, "/")}${npub}`, window.location.origin).toString();
  }, [npub]);

  const canNativeShare = useMemo(() => {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") return false;
    try {
      return !navigator.canShare || navigator.canShare({ url: shareUrl });
    } catch {
      return false;
    }
  }, [shareUrl]);

  useEffect(() => {
    setFollowHovered(false);
    setShareMenuOpen(false);
    setLinkCopied(false);
  }, [normalizedPubKey, isSignedInFollowing]);

  useEffect(() => {
    setMediaModal(null);
    setZapTarget(null);
  }, [normalizedPubKey]);

  const handleOpenMedia = useCallback((items: MediaModalItem[], index: number) => {
    if (items.length === 0) return;
    setMediaModal({ items, index });
  }, []);

  const handleCloseMedia = useCallback(() => {
    setMediaModal(null);
  }, []);

  const handleOpenZap = useCallback((target: ZapModalTarget) => {
    setZapTarget(target);
  }, []);

  const handleCloseZap = useCallback(() => {
    setZapTarget(null);
  }, []);

  const handleZapPaid = useCallback((amountSats: number, paidTarget: ZapModalTarget) => {
    if (paidTarget.targetEvent?.id) {
      const noteId = paidTarget.targetEvent.id.toLowerCase();
      setLastPaidZap((prev) => ({
        noteId,
        amountSats,
        seq: (prev?.seq ?? 0) + 1,
      }));
    }
  }, []);

  const handleMediaIndexChange = useCallback((index: number) => {
    setMediaModal((prev) => (prev ? { ...prev, index } : null));
  }, []);

  useEffect(() => {
    return () => {
      if (linkCopiedTimerRef.current) clearTimeout(linkCopiedTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!shareMenuOpen) return;
    const updateShareMenuPos = () => {
      const trigger = shareTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuWidth = 148;
      const menuHeight = 84;
      const left = Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - menuWidth - 8));
      const below = Math.round(rect.bottom + 6);
      const top =
        below + menuHeight < window.innerHeight
          ? below
          : Math.max(8, Math.round(rect.top - menuHeight - 6));
      setShareMenuPos({ top, left });
    };
    updateShareMenuPos();
    window.addEventListener("resize", updateShareMenuPos);
    window.addEventListener("scroll", updateShareMenuPos, true);
    return () => {
      window.removeEventListener("resize", updateShareMenuPos);
      window.removeEventListener("scroll", updateShareMenuPos, true);
    };
  }, [shareMenuOpen, displaySummary, aboutExpanded]);

  useEffect(() => {
    if (!shareMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (shareTriggerRef.current && shareTriggerRef.current.contains(target)) ||
        (shareMenuRef.current && shareMenuRef.current.contains(target))
      ) {
        return;
      }
      setShareMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShareMenuOpen(false);
        shareTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [shareMenuOpen]);

  const copyProfileLink = async () => {
    setShareMenuOpen(false);
    try {
      await navigator.clipboard.writeText(shareUrl);
      setLinkCopied(true);
      if (linkCopiedTimerRef.current) clearTimeout(linkCopiedTimerRef.current);
      linkCopiedTimerRef.current = setTimeout(() => setLinkCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleNativeShare = async () => {
    setShareMenuOpen(false);
    try {
      await navigator.share({
        title: displaySummary?.profile.name || "Nostr profile",
        url: shareUrl,
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        void copyProfileLink();
      }
    }
  };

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
          ? "flex-1 min-h-0 flex flex-col"
          : "flex flex-col gap-4 p-5 rounded-2xl border glass-panel"
      }
    >
      <div
        data-testid="profile-sticky-header"
        data-sheet-handle={embedded ? "true" : undefined}
        onClick={(e) => {
          if (!embedded) return;
          if ((e.target as HTMLElement | null)?.closest("button, a")) return;
          internalScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        }}
        title={embedded ? "Scroll to top" : undefined}
        className={
          embedded
            ? "shrink-0 flex flex-row gap-2.5 justify-between items-center px-4 pt-1.5 md:pt-3.5 pb-3 border-b border-slate-700/55 cursor-pointer select-none"
            : "flex flex-row gap-2.5 justify-between items-start min-h-[48px] select-none"
        }
      >
        <div className="flex flex-row gap-2.5 items-center min-w-0">
          {onBack && (
            <button
              type="button"
              data-testid="card-back-btn"
              onClick={onBack}
              aria-label="Go back"
              title="Back"
              className="inline-flex items-center justify-center w-8 h-8 -ml-1 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path
                  fillRule="evenodd"
                  d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
                  clipRule="evenodd"
                />
              </svg>
            </button>
          )}
          {displaySummary?.profile.picture ? (
            <button
              type="button"
              data-testid="profile-avatar-button"
              aria-label="View profile photo"
              title="View profile photo"
              onClick={() =>
                handleOpenMedia(
                  [
                    {
                      kind: "image",
                      url: displaySummary.profile.picture!,
                      alt: displaySummary.profile.name || "Profile photo",
                    },
                  ],
                  0
                )
              }
              className="rounded-full p-0 border-0 bg-transparent shrink-0 cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400"
            >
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
            </button>
          ) : (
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
          )}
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

      <div
        ref={setCombinedScrollRef}
        data-testid="profile-scroll-body"
        className={
          embedded
            ? "flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-4 py-3 flex flex-col gap-3"
            : "flex flex-col gap-4"
        }
      >
      {/* Primary actions row when signed in with write access: Follow/Unfollow + View as */}
      {showFollowButton && (
        <div className="flex flex-col gap-1.5 select-none">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="profile-follow-btn"
              onMouseEnter={() => setFollowHovered(true)}
              onMouseLeave={() => setFollowHovered(false)}
              onClick={() => {
                setFollowHovered(false);
                onToggleFollow?.(cardPubKey, !isSignedInFollowing);
              }}
              className={`inline-flex items-center justify-center gap-1.5 min-w-[92px] px-3.5 py-1.5 rounded-full border text-xs font-semibold backdrop-blur-md transition-colors cursor-pointer ${
                isSignedInFollowing
                  ? followHovered
                    ? "bg-rose-500/25 border-rose-400/60 text-rose-100"
                    : "bg-slate-800/75 border-slate-500/70 text-slate-100"
                  : "bg-violet-500/30 hover:bg-violet-500/40 border-violet-400/60 text-white"
              }`}
            >
              {isSignedInFollowing ? (followHovered ? "Unfollow" : "Following") : "Follow"}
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
          <div className="flex flex-row flex-wrap gap-1.5 items-center min-h-[24px] select-none">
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
            {settings.showMutes && (
              <>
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
                  <div
                    data-testid="profile-muted-by-badge"
                    className="px-2.5 py-0.5 rounded-full bg-slate-800/55 border border-slate-700/60 text-[11px] text-slate-400"
                  >
                    Muted by {displaySummary.mutedByCount.toLocaleString()}
                  </div>
                )}
                {displaySummary.mutedByFriendsCount > 0 && (
                  <div className="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/45 text-[11px] text-amber-200">
                    Muted by {displaySummary.mutedByFriendsCount} of your follows
                  </div>
                )}
              </>
            )}
          </div>

          {/* Connections / Graph by follow distance strips with unified Shuffle */}
          {(() => {
            const activeDistanceBuckets =
              isViewingAsUser && distanceState?.root === normalizedCurrentUser
                ? distanceState.buckets
                : isViewingAsUser && graphClient.getStatus().root === normalizedCurrentUser
                  ? graphClient.getCachedExploreSummary() ?? null
                  : null;
            const reachableDistanceBuckets = activeDistanceBuckets
              ? activeDistanceBuckets.filter((b) => b.distance >= 1 && b.count > 0)
              : null;
            const primaryDistanceBuckets = reachableDistanceBuckets
              ? reachableDistanceBuckets.filter(
                  (b) => b.distance <= PRIMARY_DISTANCE_MAX && !b.andAbove
                )
              : [];
            const extraDistanceBuckets = reachableDistanceBuckets
              ? reachableDistanceBuckets.filter(
                  (b) => b.distance > PRIMARY_DISTANCE_MAX || Boolean(b.andAbove)
                )
              : [];
            const extraDegreesCount = extraDistanceBuckets.reduce((sum, b) => sum + b.count, 0);
            const extraDegreesRange = formatDegreeRange(extraDistanceBuckets);
            const showDistanceGraph =
              isViewingAsUser &&
              reachableDistanceBuckets !== null &&
              reachableDistanceBuckets.length > 0;

            const canShuffle =
              displaySummary.followingCount > 1 ||
              displaySummary.followerCount > 1 ||
              (showDistanceGraph && reachableDistanceBuckets.some((b) => b.count > 1)) ||
              (settings.showMutes &&
                (displaySummary.mutedCount > 1 || displaySummary.mutedByCount > 1));

            return (
              <div className="flex flex-col gap-2.5 pt-1.5 border-t border-slate-800/75 select-none">
                <div className="flex items-center justify-between gap-2 min-h-[22px]">
                  <span className="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
                    {isViewingAsUser ? "Graph by follow distance" : "Connections"}
                  </span>
                  {canShuffle && (
                    <button
                      type="button"
                      data-testid="profile-shuffle-btn"
                      onClick={handleShuffle}
                      title="Shuffle lists"
                      className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/50 text-[11px] font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="currentColor"
                        className="w-3 h-3 opacity-85 shrink-0"
                        aria-hidden="true"
                      >
                        <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z" />
                      </svg>
                      <span>Shuffle</span>
                    </button>
                  )}
                </div>

                {showDistanceGraph ? (
                  <div data-testid="profile-distance-section" className="flex flex-col gap-2.5">
                    {primaryDistanceBuckets.map((b) => (
                      <DistanceAvatarStrip
                        key={b.andAbove ? `${b.distance}+` : b.distance}
                        distance={b.distance}
                        andAbove={b.andAbove}
                        count={b.count}
                        pubKey={displaySummary.pubKey}
                        graphVersion={graphVersion}
                        shuffleSeed={shuffleSeed}
                        ready={ready}
                      />
                    ))}
                    {moreDegreesExpanded &&
                      extraDistanceBuckets.map((b) => (
                        <DistanceAvatarStrip
                          key={b.andAbove ? `${b.distance}+` : b.distance}
                          distance={b.distance}
                          andAbove={b.andAbove}
                          count={b.count}
                          pubKey={displaySummary.pubKey}
                          graphVersion={graphVersion}
                          shuffleSeed={shuffleSeed}
                          ready={ready}
                        />
                      ))}
                    {extraDistanceBuckets.length > 0 && (
                      <button
                        type="button"
                        data-testid="profile-more-degrees-toggle"
                        aria-expanded={moreDegreesExpanded}
                        onClick={() => setMoreDegreesExpanded((v) => !v)}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-slate-800/45 hover:bg-slate-800/75 border border-slate-700/50 text-xs text-slate-300 hover:text-white transition-colors cursor-pointer"
                      >
                        <span className="font-medium">
                          {moreDegreesExpanded
                            ? "Show fewer degrees"
                            : `More degrees (${extraDegreesRange})`}
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-slate-400 tabular-nums shrink-0">
                          {!moreDegreesExpanded && (
                            <span>{extraDegreesCount.toLocaleString()}</span>
                          )}
                          <svg
                            viewBox="0 0 20 20"
                            fill="currentColor"
                            className={`w-3.5 h-3.5 transition-transform duration-150 ${
                              moreDegreesExpanded ? "rotate-180" : ""
                            }`}
                            aria-hidden="true"
                          >
                            <path
                              fillRule="evenodd"
                              d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                              clipRule="evenodd"
                            />
                          </svg>
                        </span>
                      </button>
                    )}
                  </div>
                ) : (
                  <FollowAvatarStrip
                    testId="profile-following-strip"
                    pubKey={displaySummary.pubKey}
                    relation="following"
                    label="Following"
                    totalCount={displaySummary.followingCount}
                    graphVersion={graphVersion}
                    shuffleSeed={shuffleSeed}
                    ready={ready}
                  />
                )}

                <div className={showDistanceGraph ? "flex flex-col gap-2.5 pt-2.5 border-t border-slate-800/70" : "flex flex-col gap-2.5"}>
                  <FollowAvatarStrip
                    testId="profile-followers-strip"
                    pubKey={displaySummary.pubKey}
                    relation="followers"
                    label="Known followers"
                    totalCount={displaySummary.followerCount}
                    graphVersion={graphVersion}
                    shuffleSeed={shuffleSeed}
                    ready={ready}
                  />
                  {settings.showMutes && (
                    <>
                      <FollowAvatarStrip
                        testId="profile-mute-list-strip"
                        pubKey={displaySummary.pubKey}
                        relation="muted"
                        label="Mute list"
                        totalCount={displaySummary.mutedCount}
                        graphVersion={graphVersion}
                        shuffleSeed={shuffleSeed}
                        ready={ready}
                      />
                      <FollowAvatarStrip
                        testId="profile-muted-by-strip"
                        pubKey={displaySummary.pubKey}
                        relation="mutedBy"
                        label="Muted by"
                        totalCount={displaySummary.mutedByCount}
                        graphVersion={graphVersion}
                        shuffleSeed={shuffleSeed}
                        ready={ready}
                      />
                    </>
                  )}
                </div>
              </div>
            );
          })()}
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

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/75 select-none">
        <a
          href={`https://social.iris.to/${npub}`}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn-primary text-xs font-medium"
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
          data-testid="profile-tip-btn"
          onClick={() =>
            handleOpenZap({
              recipientPubKey: cardPubKey,
              recipientName: displaySummary?.profile.name,
              recipientNip05: displaySummary?.profile.nip05,
              recipientPicture: displaySummary?.profile.picture,
              recipientDistance: displaySummary?.distance,
              recipientMutualCount: displaySummary?.followedByFriendsCount,
            })
          }
          title="Send a Lightning tip"
          className="inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-full glass-btn text-xs font-medium text-amber-200 hover:text-amber-100 cursor-pointer"
        >
          <svg
            viewBox="0 0 16 17"
            fill="currentColor"
            className="w-3.5 h-3.5 text-amber-400 shrink-0"
            aria-hidden="true"
          >
            <path
              fillRule="evenodd"
              clipRule="evenodd"
              d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
            />
          </svg>
          <span>Tip</span>
        </button>
        <button
          ref={shareTriggerRef}
          type="button"
          data-testid="profile-share-btn"
          onClick={() => {
            if (canNativeShare) {
              setShareMenuOpen((v) => !v);
            } else {
              void copyProfileLink();
            }
          }}
          aria-expanded={canNativeShare ? shareMenuOpen : undefined}
          title={canNativeShare ? "Share profile" : `Copy link (${shareUrl})`}
          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-full glass-btn text-xs font-medium cursor-pointer"
        >
          {linkCopied ? (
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
              viewBox="0 0 24 24"
              fill="currentColor"
              className="w-3.5 h-3.5 opacity-80 shrink-0"
              aria-hidden="true"
            >
              <path d="M12 2.58582L18.2071 8.79292L16.7929 10.2071L13 6.41424V16H11V6.41424L7.20711 10.2071L5.79289 8.79292L12 2.58582ZM3 18V14H5V18C5 18.5523 5.44772 19 6 19H18C18.5523 19 19 18.5523 19 18V14H21V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18Z" />
            </svg>
          )}
          <span className="inline-grid">
            <span className={`col-start-1 row-start-1 ${linkCopied ? "invisible" : ""}`}>
              Share
            </span>
            <span className={`col-start-1 row-start-1 text-center ${linkCopied ? "" : "invisible"}`}>
              Copied
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={copyNpub}
          title={`Copy ${npub}`}
          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-full glass-btn text-xs font-medium cursor-pointer"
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

      <UserPostsFeed
        pubKey={cardPubKey}
        author={
          displaySummary
            ? {
                name: displaySummary.profile.name,
                nip05: displaySummary.profile.nip05,
                picture: displaySummary.profile.picture,
                distance: displaySummary.distance,
                mutualCount: displaySummary.followedByFriendsCount,
              }
            : undefined
        }
        focusedPost={focusedPost}
        viewerPubKey={signedInPubKey ?? currentUser}
        signedInPubKey={signedInPubKey}
        canWrite={canWrite}
        onLikePost={onLikePost}
        onRepostPost={onRepostPost}
        onReplyPost={onReplyPost}
        onOpenMedia={handleOpenMedia}
        onOpenZap={handleOpenZap}
        onOpenThread={onOpenThread}
        lastPaidZap={lastPaidZap}
        onRequireSignIn={onRequireSignIn}
      />
      </div>

      <MediaModal
        open={mediaModal !== null}
        items={mediaModal?.items ?? []}
        index={mediaModal?.index ?? 0}
        onClose={handleCloseMedia}
        onIndexChange={handleMediaIndexChange}
      />

      <ZapModal
        open={zapTarget !== null}
        target={zapTarget}
        onClose={handleCloseZap}
        onPaid={handleZapPaid}
      />

      {shareMenuOpen &&
        canNativeShare &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={shareMenuRef}
            role="menu"
            aria-label="Share profile"
            data-testid="profile-share-menu"
            style={{ top: shareMenuPos.top, left: shareMenuPos.left, minWidth: 148 }}
            className="fixed z-50 rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
          >
            <button
              type="button"
              role="menuitem"
              data-testid="profile-share-copy-link"
              onClick={() => void copyProfileLink()}
              className="w-full px-3 py-2 rounded-xl text-xs font-medium text-left text-slate-200 hover:bg-slate-800/75 hover:text-white transition-colors cursor-pointer"
            >
              Copy link
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="profile-share-native"
              onClick={() => void handleNativeShare()}
              className="w-full px-3 py-2 rounded-xl text-xs font-medium text-left text-slate-200 hover:bg-slate-800/75 hover:text-white transition-colors cursor-pointer"
            >
              Share via…
            </button>
          </div>,
          document.body
        )}
    </div>
  );
};

export default ProfileCard;
