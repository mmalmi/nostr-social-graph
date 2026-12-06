import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import { Avatar } from "../ui/Avatar";
import { DistancePill } from "../ui/Badge";
import { CustomEmoji } from "../ui/CustomEmoji";
import MediaModal, { type MediaModalItem } from "../ui/MediaModal";
import { NoteEngagementBar } from "../ui/NoteEngagementBar";
import ProxyImg from "../ui/ProxyImg";
import { UserName } from "../ui/UserName";
import { getCachedNoteEngagement, updateSharedNoteEngagement } from "../ui/UserPostsFeed";
import { ZapModal, type ZapModalTarget } from "../ui/ZapModal";
import { blurhashToDataUrl } from "../utils/blurhash";
import {
  encodeProfileRoutePath,
  encodeThreadRoutePath,
  getKnownEvent,
  hasActiveTextSelection,
  primeKnownEvent,
  primeKnownEvents,
  shouldIgnorePostCardClick,
} from "../utils/cardRouteStack";
import { resolveDisplayName } from "../utils/coolName";
import { resolveStableMediaAspectRatio } from "../utils/feedStability";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
import {
  fetchEventById,
  fetchNoteEngagementEvents,
  requestMissingProfiles,
} from "../utils/liveNostr";
import {
  EMPTY_NOTE_ENGAGEMENT,
  buildIrisNoteUrl,
  extractEngagementActorPubkey,
  extractImetaMedia,
  extractReactionDisplay,
  formatRelativeNoteTime,
  getDirectReplyTargetId,
  getThreadRootEventId,
  mergeNoteEngagement,
  mergeNoteMedia,
  parseNoteContent,
  summarizeNoteEngagements,
  type NoteEngagementSummary,
} from "../utils/noteParser";
import {
  planThreadViewportAnchor,
  presentThreadReplies,
  shouldRenderThreadContextEmbeds,
  type ThreadReplyPresentation,
} from "../utils/threadStability";
import { settingsStore } from "../utils/settings";
import { graphClient } from "../worker/graphClient";

const MAX_ANCESTOR_HOPS = 6;

interface ThreadAuthorMeta {
  name?: string;
  nip05?: string;
  picture?: string;
  distance?: number;
  mutualCount?: number;
}

function seedKnownAncestors(event: NostrEvent | null): NostrEvent[] {
  if (!event) return [];
  const chain: NostrEvent[] = [];
  const visited = new Set<string>([event.id.toLowerCase()]);
  let cur: NostrEvent = event;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
    const directParent = getDirectReplyTargetId(cur.tags);
    const rootFallback = hop === 0 ? getThreadRootEventId(cur.tags) : null;
    const targetId =
      directParent && !visited.has(directParent)
        ? directParent
        : rootFallback && !visited.has(rootFallback)
          ? rootFallback
          : null;
    if (!targetId) break;
    visited.add(targetId);
    const known = getKnownEvent(targetId);
    if (!known) break;
    chain.unshift(known);
    cur = known;
  }
  return chain;
}

function seedCachedAuthors(pubKeys: readonly (string | null | undefined)[]): {
  authors: Record<string, ThreadAuthorMeta>;
  fullKeys: Set<string>;
} {
  const authors: Record<string, ThreadAuthorMeta> = {};
  const fullKeys = new Set<string>();
  for (let i = 0; i < pubKeys.length; i++) {
    const raw = pubKeys[i];
    if (!raw) continue;
    const pk = raw.toLowerCase();
    if (authors[pk]) continue;
    const summary = graphClient.getCachedProfileSummary(pk);
    if (summary) {
      fullKeys.add(pk);
      authors[pk] = {
        name: summary.profile.name,
        nip05: summary.profile.nip05,
        picture: summary.profile.picture,
        distance: summary.distance,
        mutualCount: summary.followedByFriendsCount,
      };
    } else {
      const profile = graphClient.getCachedProfile(pk);
      if (profile) {
        authors[pk] = {
          name: profile.name,
          nip05: profile.nip05,
          picture: profile.picture,
        };
      }
    }
  }
  return { authors, fullKeys };
}

export interface ThreadCardProps {
  eventId: string;
  authorHint?: string;
  relaysHint?: readonly string[];
  active?: boolean;
  currentUser: string;
  signedInPubKey?: string | null;
  canWrite?: boolean;
  graphVersion: number;
  ready: boolean;
  scrollBodyRef?: React.Ref<HTMLDivElement>;
  onBack: () => void;
  onClose?: () => void;
  onOpenThread: (event: NostrEvent) => void;
  onAuthorResolved?: (pubKey: string) => void;
  onLikePost?: (
    target: NostrEvent,
    content?: string,
    emojiTag?: string[]
  ) => Promise<NostrEvent | null>;
  onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
  onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
  onRequireSignIn?: () => void;
}

interface ThreadNoteCardProps {
  event: NostrEvent;
  author?: ThreadAuthorMeta;
  variant: "ancestor" | "main" | "reply";
  engagement?: NoteEngagementSummary;
  showConnectorBelow?: boolean;
  showEmbeds?: boolean;
  onOpenThread?: (event: NostrEvent) => void;
  onReplyClick: (event: NostrEvent) => void;
  onLike: (event: NostrEvent, content?: string, emojiTag?: string[]) => void;
  onRepost: (event: NostrEvent) => void;
  onZap: (event: NostrEvent, author?: ThreadAuthorMeta) => void;
  onOpenMedia: (items: MediaModalItem[], index: number) => void;
}

function formatFullNoteTimestamp(createdAtSec: number): string {
  try {
    return new Date(createdAtSec * 1000).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

const ThreadNoteCard: React.FC<ThreadNoteCardProps> = React.memo(
  ({
    event,
    author,
    variant,
    engagement = EMPTY_NOTE_ENGAGEMENT,
    showConnectorBelow = false,
    showEmbeds = true,
    onOpenThread,
    onReplyClick,
    onLike,
    onRepost,
    onZap,
    onOpenMedia,
  }) => {
    const parsed = useMemo(
      () => parseNoteContent(event.content, event.tags),
      [event.content, event.tags]
    );
    const media = useMemo(
      () => mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)),
      [parsed.media, event.tags]
    );
    const irisUrl = useMemo(() => buildIrisNoteUrl(event), [event.id, event.pubkey, event.kind]);
    const threadPath = useMemo(() => encodeThreadRoutePath(event), [event.id, event.pubkey, event.kind]);
    const authorPubKey = event.pubkey.toLowerCase();
    const authorPath = useMemo(() => encodeProfileRoutePath(authorPubKey), [authorPubKey]);
    const timeLabel = useMemo(() => formatRelativeNoteTime(event.created_at), [event.created_at]);
    const fullTimeLabel = useMemo(() => formatFullNoteTimestamp(event.created_at), [event.created_at]);

    const clickable = variant !== "main" && Boolean(onOpenThread);

    const handleCardClick = useCallback(
      (e: React.MouseEvent<HTMLElement>) => {
        if (!clickable || !onOpenThread) return;
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
        e.preventDefault();
        onOpenThread(event);
      },
      [clickable, onOpenThread, event]
    );

    const handleCardKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLElement>) => {
        if (!clickable || !onOpenThread) return;
        if (e.key !== "Enter" && e.key !== " ") return;
        if (shouldIgnorePostCardClick(e.target)) return;
        e.preventDefault();
        onOpenThread(event);
      },
      [clickable, onOpenThread, event]
    );

    const handleToggleReplies = useCallback(() => onReplyClick(event), [onReplyClick, event]);
    const handleLike = useCallback(
      (content?: string, emojiTag?: string[]) => onLike(event, content, emojiTag),
      [onLike, event]
    );
    const handleRepost = useCallback(() => onRepost(event), [onRepost, event]);
    const handleZap = useCallback(() => onZap(event, author), [onZap, event, author]);

    const testId =
      variant === "main"
        ? "thread-main-note"
        : variant === "ancestor"
          ? "thread-ancestor-item"
          : "thread-reply-item";

    return (
      <div className="relative flex flex-col">
        <article
          data-testid={testId}
          data-post-id={event.id.toLowerCase()}
          role={clickable ? "link" : undefined}
          tabIndex={clickable ? 0 : undefined}
          aria-label={clickable ? "Open thread" : undefined}
          onClick={clickable ? handleCardClick : undefined}
          onKeyDown={clickable ? handleCardKeyDown : undefined}
          className={`rounded-xl glass-card p-3 flex flex-col gap-2 transition-colors duration-150 [contain:layout_style] ${
            variant === "main"
              ? "ring-1 ring-violet-400/50 bg-slate-900/65 text-[13px]"
              : "text-xs"
          } ${
            clickable
              ? "cursor-pointer hover:border-slate-500/70 hover:bg-slate-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
              : ""
          }`}
        >
          {/* Author + timestamp row */}
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <Link
              to={authorPath}
              data-testid={`${testId}-author`}
              onMouseEnter={() => setHoveredGraphUser(authorPubKey)}
              onMouseLeave={() => clearHoveredGraphUser(authorPubKey)}
              className="flex items-center gap-1.5 min-w-0 flex-1 group"
            >
              <Avatar
                width={variant === "main" ? 30 : 22}
                pubKey={authorPubKey}
                name={author?.name}
                nip05={author?.nip05}
                picture={author?.picture}
                distance={author?.distance}
                followedByFriendsCount={author?.mutualCount}
                showBadge={false}
                showTooltip={false}
                highlightInGraph={false}
              />
              <UserName
                pubKey={authorPubKey}
                name={author?.name}
                nip05={author?.nip05}
                className={`${
                  variant === "main" ? "text-[13px] font-semibold" : "text-xs"
                } min-w-0 truncate group-hover:underline`}
              />
              {author?.distance !== undefined && (
                <DistancePill
                  distance={author.distance}
                  followedByFriendsCount={author.mutualCount}
                />
              )}
            </Link>

            <div className="flex items-center gap-1.5 shrink-0">
              {variant === "main" ? (
                <span className="text-slate-400" title={fullTimeLabel}>
                  {timeLabel}
                </span>
              ) : (
                <Link
                  to={threadPath}
                  onClick={() => primeKnownEvent(event)}
                  className="hover:text-slate-200 transition-colors"
                  title={fullTimeLabel}
                >
                  {timeLabel}
                </Link>
              )}
              <a
                href={irisUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center text-slate-500 hover:text-violet-300 transition-colors shrink-0"
                title="Open post on social.iris.to"
                aria-label="Open post on social.iris.to"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                  <path
                    fillRule="evenodd"
                    d="M5.22 14.78a.75.75 0 0 0 1.06 0l7.22-7.22v5.69a.75.75 0 0 0 1.5 0v-7.5a.75.75 0 0 0-.75-.75h-7.5a.75.75 0 0 0 0 1.5h5.69l-7.22 7.22a.75.75 0 0 0 0 1.06Z"
                    clipRule="evenodd"
                  />
                </svg>
              </a>
            </div>
          </div>

          {/* Content */}
          {parsed.segments.length > 0 && (
            <div
              className={`${
                variant === "main" ? "leading-[21px] text-slate-100" : "leading-[19px] text-slate-200/95"
              } whitespace-pre-wrap break-words [overflow-wrap:anywhere]`}
            >
              {parsed.segments.map((seg, i) => {
                if (seg.type === "text") {
                  return <React.Fragment key={i}>{seg.text}</React.Fragment>;
                }
                if (seg.type === "mention") {
                  let npubPath = seg.bech32;
                  try {
                    npubPath = nip19.npubEncode(seg.pubkey);
                  } catch {
                    // keep original bech32
                  }
                  return (
                    <Link
                      key={i}
                      to={`/${npubPath}`}
                      onMouseEnter={() => setHoveredGraphUser(seg.pubkey)}
                      onMouseLeave={() => clearHoveredGraphUser(seg.pubkey)}
                      className="text-violet-300 hover:text-violet-200 hover:underline font-medium"
                    >
                      @
                      <UserName
                        pubKey={seg.pubkey}
                        realClassName="text-violet-300 font-medium"
                        placeholderClassName="text-violet-300/80 italic"
                      />
                    </Link>
                  );
                }
                if (seg.type === "event-ref") {
                  const isThreadRef = /^(?:note1|nevent1)/i.test(seg.bech32);
                  if (isThreadRef) {
                    return (
                      <Link
                        key={i}
                        to={`/${seg.bech32}`}
                        className="inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"
                      >
                        {seg.label}
                      </Link>
                    );
                  }
                  return (
                    <a
                      key={i}
                      href={seg.irisUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"
                    >
                      {seg.label}
                    </a>
                  );
                }
                if (seg.type === "hashtag") {
                  return (
                    <span key={i} className="text-violet-300/90 font-medium">
                      #{seg.tag}
                    </span>
                  );
                }
                if (seg.type === "custom-emoji") {
                  return (
                    <CustomEmoji
                      key={i}
                      shortcode={seg.shortcode}
                      url={seg.url}
                      size={16}
                      className="mx-0.5"
                    />
                  );
                }
                return (
                  <a
                    key={i}
                    href={seg.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-violet-300 hover:text-violet-200 hover:underline"
                  >
                    {seg.label}
                  </a>
                );
              })}
            </div>
          )}

          {/* Media */}
          {showEmbeds && media.length > 0 && (
            <div className={`grid gap-1.5 ${media.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
              {media.map((item, idx) =>
                item.kind === "image" ? (
                  <button
                    key={item.url}
                    type="button"
                    aria-label="Open image"
                    onClick={() => onOpenMedia(media, idx)}
                    style={{
                      aspectRatio: resolveStableMediaAspectRatio({
                        width: item.width,
                        height: item.height,
                        isGrid: media.length > 1,
                      }),
                    }}
                    className="block w-full max-h-60 overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50 cursor-zoom-in p-0 text-left hover:border-slate-500/70 transition-colors"
                  >
                    <ProxyImg
                      src={item.url}
                      width={320}
                      square={false}
                      blurhash={item.blurhash}
                      mediaWidth={item.width}
                      mediaHeight={item.height}
                      alt={item.alt ?? ""}
                      className="w-full h-full object-cover block"
                    />
                  </button>
                ) : (
                  <div
                    key={item.url}
                    className="relative aspect-video max-h-60 w-full overflow-hidden rounded-lg bg-black/50 border border-slate-700/50"
                  >
                    <video
                      src={item.url}
                      poster={
                        item.blurhash
                          ? blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined
                          : undefined
                      }
                      controls
                      playsInline
                      preload="metadata"
                      className="w-full h-full object-cover"
                    />
                    <button
                      type="button"
                      aria-label="Open video in media viewer"
                      title="Open in media viewer"
                      onClick={(e) => {
                        const vid = e.currentTarget.parentElement?.querySelector("video");
                        vid?.pause();
                        onOpenMedia(media, idx);
                      }}
                      className="absolute top-2 right-2 inline-flex items-center justify-center w-7 h-7 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors cursor-pointer"
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                        <path d="M13.28 7.78l3.22-3.22v2.69a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.69l-3.22 3.22a.75.75 0 001.06 1.06zM2 17.25v-4.5a.75.75 0 011.5 0v2.69l3.22-3.22a.75.75 0 011.06 1.06L4.56 16.5h2.69a.75.75 0 010 1.5h-4.5a.747.747 0 01-.75-.75z" />
                      </svg>
                    </button>
                  </div>
                )
              )}
            </div>
          )}

          {variant === "main" && fullTimeLabel && (
            <div className="text-[11px] text-slate-400/90 pt-0.5">{fullTimeLabel}</div>
          )}

          <NoteEngagementBar
            engagement={engagement}
            irisUrl={irisUrl}
            repliesOpen={variant === "main"}
            onToggleReplies={handleToggleReplies}
            onRepost={handleRepost}
            onLike={handleLike}
            onZap={handleZap}
          />
        </article>

        {showConnectorBelow && (
          <div className="h-3 pl-6 flex items-stretch pointer-events-none" aria-hidden="true">
            <div className="w-0.5 bg-slate-600/65 rounded-full" />
          </div>
        )}
      </div>
    );
  }
);

export const ThreadCard: React.FC<ThreadCardProps> = ({
  eventId,
  authorHint,
  relaysHint,
  active = true,
  currentUser,
  signedInPubKey = null,
  canWrite = false,
  graphVersion,
  ready,
  scrollBodyRef,
  onBack,
  onClose,
  onOpenThread,
  onAuthorResolved,
  onLikePost,
  onRepostPost,
  onReplyPost,
  onRequireSignIn,
}) => {
  const normalizedEventId = eventId.toLowerCase();
  const normalizedViewer = signedInPubKey?.toLowerCase() ?? null;
  const localScrollRef = useRef<HTMLDivElement | null>(null);
  const innerContentRef = useRef<HTMLDivElement | null>(null);
  const mainNoteWrapRef = useRef<HTMLDivElement | null>(null);
  const replyListRef = useRef<HTMLDivElement | null>(null);
  const replyInputRef = useRef<HTMLInputElement | null>(null);
  const prevEventIdRef = useRef(normalizedEventId);
  const anchorBottomReserveRef = useRef(0);

  const initialSeed = useMemo(() => {
    const known = getKnownEvent(normalizedEventId);
    const knownAncestors = seedKnownAncestors(known);
    const cachedEng = getCachedNoteEngagement(normalizedEventId);
    const initialPks: (string | null | undefined)[] = [
      authorHint,
      known?.pubkey,
      ...knownAncestors.map((ev) => ev.pubkey),
      ...(cachedEng?.replyEvents.map((ev) => ev.pubkey) ?? []),
    ];
    const seededAuthors = seedCachedAuthors(initialPks);
    return { known, knownAncestors, cachedEng, seededAuthors };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [mainEvent, setMainEvent] = useState<NostrEvent | null>(() => initialSeed.known);
  const [loadingMain, setLoadingMain] = useState<boolean>(() => !initialSeed.known);
  const [ancestors, setAncestors] = useState<NostrEvent[]>(() => initialSeed.knownAncestors);
  const [engagements, setEngagements] = useState<Record<string, NoteEngagementSummary>>(() =>
    initialSeed.cachedEng ? { [normalizedEventId]: initialSeed.cachedEng } : {}
  );
  const [loadingReplies, setLoadingReplies] = useState(true);
  const [showLoadingRepliesIndicator, setShowLoadingRepliesIndicator] = useState(false);
  const [resolvedAuthors, setResolvedAuthors] = useState<Record<string, ThreadAuthorMeta>>(
    () => initialSeed.seededAuthors.authors
  );
  const [replyDraft, setReplyDraft] = useState("");
  const [replySubmitting, setReplySubmitting] = useState(false);
  const [mediaModal, setMediaModal] = useState<{ items: MediaModalItem[]; index: number } | null>(
    null
  );
  const [zapTarget, setZapTarget] = useState<ZapModalTarget | null>(null);

  const resolvedAuthorKeysRef = useRef<Set<string>>(new Set(initialSeed.seededAuthors.fullKeys));
  const requestedAuthorPksRef = useRef<Set<string>>(new Set());
  const replyOrderRef = useRef<Map<string, number>>(new Map());
  const ancestorAnchorRef = useRef<{ mainTopBefore: number } | null>(null);
  const replyPresentationRef = useRef<ThreadReplyPresentation>({ shown: [], held: new Set() });
  const [replyPresentation, setReplyPresentation] = useState<ThreadReplyPresentation>(() => ({
    shown: initialSeed.cachedEng?.replyEvents ?? [],
    held: new Set(),
  }));
  replyPresentationRef.current = replyPresentation;

  const setCombinedScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      localScrollRef.current = node;
      if (typeof scrollBodyRef === "function") {
        scrollBodyRef(node);
      } else if (scrollBodyRef && "current" in scrollBodyRef) {
        (scrollBodyRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [scrollBodyRef]
  );

  // Merge active relays with any NIP-19 nevent relay hints
  const effectiveRelays = useMemo(() => {
    const activeRelays = settingsStore.getActiveRelays();
    if (!relaysHint || relaysHint.length === 0) return activeRelays;
    return Array.from(new Set([...relaysHint, ...activeRelays])).slice(0, 8);
  }, [relaysHint]);

  // Reset per-thread state ONLY if eventId prop changes on a reused instance (never on initial mount)
  useEffect(() => {
    if (prevEventIdRef.current === normalizedEventId) return;
    prevEventIdRef.current = normalizedEventId;
    const known = getKnownEvent(normalizedEventId);
    const knownAncestors = seedKnownAncestors(known);
    const cachedEng = getCachedNoteEngagement(normalizedEventId);
    const seeded = seedCachedAuthors([
      authorHint,
      known?.pubkey,
      ...knownAncestors.map((ev) => ev.pubkey),
      ...(cachedEng?.replyEvents.map((ev) => ev.pubkey) ?? []),
    ]);
    resolvedAuthorKeysRef.current = new Set(seeded.fullKeys);
    requestedAuthorPksRef.current.clear();
    anchorBottomReserveRef.current = 0;
    if (innerContentRef.current) {
      innerContentRef.current.style.paddingBottom = "";
    }
    setMainEvent(known);
    setLoadingMain(!known);
    setAncestors(knownAncestors);
    setEngagements(cachedEng ? { [normalizedEventId]: cachedEng } : {});
    setResolvedAuthors(seeded.authors);
    setLoadingReplies(true);
    setShowLoadingRepliesIndicator(false);
    setReplyDraft("");
    setMediaModal(null);
    setZapTarget(null);
    replyOrderRef.current = new Map();
    ancestorAnchorRef.current = null;
    const resetPres: ThreadReplyPresentation = {
      shown: cachedEng?.replyEvents ?? [],
      held: new Set(),
    };
    replyPresentationRef.current = resetPres;
    setReplyPresentation(resetPres);
  }, [normalizedEventId, authorHint]);

  // Avoid flashing "Loading replies…" on fast cached/local threads
  useEffect(() => {
    if (!loadingReplies) {
      setShowLoadingRepliesIndicator(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingRepliesIndicator(true), 240);
    return () => clearTimeout(timer);
  }, [loadingReplies]);

  // Helper: resolve author summaries from the local graph worker BEFORE committing new cards
  const hydrateAuthorSummaries = useCallback(
    async (rawPubKeys: readonly (string | null | undefined)[]): Promise<Record<string, ThreadAuthorMeta>> => {
      const syncHits: Record<string, ThreadAuthorMeta> = {};
      const missing: string[] = [];
      for (let i = 0; i < rawPubKeys.length; i++) {
        const raw = rawPubKeys[i];
        if (!raw) continue;
        const pk = raw.toLowerCase();
        if (resolvedAuthorKeysRef.current.has(pk) || requestedAuthorPksRef.current.has(pk)) continue;
        const cached = graphClient.getCachedProfileSummary(pk);
        if (cached) {
          resolvedAuthorKeysRef.current.add(pk);
          syncHits[pk] = {
            name: cached.profile.name,
            nip05: cached.profile.nip05,
            picture: cached.profile.picture,
            distance: cached.distance,
            mutualCount: cached.followedByFriendsCount,
          };
        } else {
          requestedAuthorPksRef.current.add(pk);
          missing.push(pk);
        }
      }

      if (missing.length === 0) return syncHits;

      const entries = await Promise.all(
        missing.map(async (pk) => {
          try {
            const summary = await graphClient.getProfileSummary(pk);
            return [
              pk,
              {
                name: summary.profile.name,
                nip05: summary.profile.nip05,
                picture: summary.profile.picture,
                distance: summary.distance,
                mutualCount: summary.followedByFriendsCount,
              } satisfies ThreadAuthorMeta,
            ] as const;
          } catch {
            requestedAuthorPksRef.current.delete(pk);
            return null;
          }
        })
      );

      const updates: Record<string, ThreadAuthorMeta> = { ...syncHits };
      const needRelayKind0: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        const [pk, meta] = entry;
        resolvedAuthorKeysRef.current.add(pk);
        updates[pk] = meta;
        if (!meta.name || !meta.picture) needRelayKind0.push(pk);
      }
      if (needRelayKind0.length > 0) {
        requestMissingProfiles(needRelayKind0, (profile) => {
          void graphClient.upsertProfile(profile);
        });
      }
      return updates;
    },
    []
  );

  // Notify Main of author pubkey so the graph star stays selected
  const resolvedMainAuthor = mainEvent?.pubkey?.toLowerCase() ?? authorHint?.toLowerCase() ?? null;
  useEffect(() => {
    if (active && resolvedMainAuthor && onAuthorResolved) {
      onAuthorResolved(resolvedMainAuthor);
    }
  }, [active, resolvedMainAuthor, onAuthorResolved]);

  // Update document title when active
  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    if (resolvedMainAuthor) {
      const meta = resolvedAuthors[resolvedMainAuthor];
      const name = resolveDisplayName(meta?.name, resolvedMainAuthor, meta?.nip05).text;
      document.title = `Post by ${name} · Nostr Social Graph`;
    } else {
      document.title = "Thread · Nostr Social Graph";
    }
  }, [active, resolvedMainAuthor, resolvedAuthors]);

  // Fetch main note if not already cached
  useEffect(() => {
    const known = getKnownEvent(normalizedEventId);
    if (known) {
      setMainEvent(known);
      setLoadingMain(false);
      return;
    }
    let cancelled = false;
    setLoadingMain(true);
    const req = fetchEventById(normalizedEventId, {
      relays: effectiveRelays,
      timeoutMs: 4_500,
    });
    void req.promise.then((ev) => {
      if (cancelled) return;
      if (ev) {
        primeKnownEvent(ev);
        setMainEvent(ev);
      }
      setLoadingMain(false);
    });
    return () => {
      cancelled = true;
      req.cancel();
    };
  }, [normalizedEventId, effectiveRelays]);

  // Walk parent / ancestor chain upward from mainEvent, hydrating authors & committing cleanly with viewport anchor
  useEffect(() => {
    if (!mainEvent) return;
    let cancelled = false;
    const activeCancels: (() => void)[] = [];

    const captureMainNoteAnchor = () => {
      const scroller = localScrollRef.current;
      const mainEl = mainNoteWrapRef.current;
      if (active && scroller && mainEl) {
        ancestorAnchorRef.current = {
          mainTopBefore: mainEl.getBoundingClientRect().top,
        };
      }
    };

    const loadAncestors = async () => {
      const chain: NostrEvent[] = [];
      const visited = new Set<string>([mainEvent.id.toLowerCase()]);
      let cur: NostrEvent = mainEvent;

      for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
        if (cancelled) return;
        const directParent = getDirectReplyTargetId(cur.tags);
        const rootFallback = hop === 0 ? getThreadRootEventId(cur.tags) : null;
        const targetId =
          directParent && !visited.has(directParent)
            ? directParent
            : rootFallback && !visited.has(rootFallback)
              ? rootFallback
              : null;
        if (!targetId) break;
        visited.add(targetId);

        let parentEv = getKnownEvent(targetId);
        if (!parentEv) {
          const req = fetchEventById(targetId, {
            relays: effectiveRelays,
            timeoutMs: 3_500,
          });
          activeCancels.push(req.cancel);
          parentEv = await req.promise;
          if (cancelled) return;
          if (parentEv) primeKnownEvent(parentEv);
        }

        if (!parentEv) {
          if (rootFallback && rootFallback !== targetId && !visited.has(rootFallback)) {
            visited.add(rootFallback);
            let rootEv = getKnownEvent(rootFallback);
            if (!rootEv) {
              const req = fetchEventById(rootFallback, {
                relays: effectiveRelays,
                timeoutMs: 3_500,
              });
              activeCancels.push(req.cancel);
              rootEv = await req.promise;
              if (cancelled) return;
              if (rootEv) primeKnownEvent(rootEv);
            }
            if (rootEv) {
              chain.unshift(rootEv);
            }
          }
          break;
        }

        chain.unshift(parentEv);
        cur = parentEv;
      }

      if (cancelled || chain.length === 0) return;

      // Resolve all ancestor author metadata BEFORE committing so ancestors paint without placeholder flicker
      const authorUpdates = await hydrateAuthorSummaries(chain.map((ev) => ev.pubkey));
      if (cancelled) return;

      setAncestors((prev) => {
        if (
          prev.length === chain.length &&
          prev.every((ev, idx) => ev.id.toLowerCase() === chain[idx].id.toLowerCase())
        ) {
          return prev;
        }
        captureMainNoteAnchor();
        return chain;
      });
      if (Object.keys(authorUpdates).length > 0) {
        setResolvedAuthors((prev) => ({ ...prev, ...authorUpdates }));
      }
    };

    void loadAncestors();
    return () => {
      cancelled = true;
      for (const cancel of activeCancels) cancel();
    };
  }, [mainEvent, effectiveRelays, active, hydrateAuthorSummaries]);

  // Keep the focused main note at the EXACT same viewport pixel when late ancestors prepend above it
  // (ported from iris-social's `planThreadViewportAnchor` — works even at scrollTop === 0 on short threads!)
  useLayoutEffect(() => {
    const anchor = ancestorAnchorRef.current;
    if (!anchor) return;
    ancestorAnchorRef.current = null;
    const scroller = localScrollRef.current;
    const mainEl = mainNoteWrapRef.current;
    if (!scroller || !mainEl || !active) return;

    const inner = innerContentRef.current;
    // Measure actual unclamped content height (scroller.scrollHeight is clamped >= clientHeight on short threads)
    const verticalPad =
      (parseFloat(getComputedStyle(scroller).paddingTop) || 0) +
      (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
    const actualContentHeight = inner ? inner.offsetHeight + verticalPad : scroller.scrollHeight;

    const plan = planThreadViewportAnchor({
      anchorTopBefore: anchor.mainTopBefore,
      anchorTopAfter: mainEl.getBoundingClientRect().top,
      clientHeight: scroller.clientHeight,
      currentOffset: scroller.scrollTop,
      scrollHeight: actualContentHeight,
    });
    if (!plan) return;

    if (plan.bottomReservePx > 0) {
      anchorBottomReserveRef.current += plan.bottomReservePx;
      if (inner) {
        inner.style.paddingBottom = `${Math.ceil(anchorBottomReserveRef.current)}px`;
      }
      scroller.setAttribute(
        "data-thread-anchor-reserve",
        String(Math.round(anchorBottomReserveRef.current))
      );
    }
    scroller.scrollTop = plan.targetOffset;
    // Second safety check in case subpixel rounding left any shortfall
    const shortfall = plan.targetOffset - scroller.scrollTop;
    if (shortfall > 1 && inner) {
      anchorBottomReserveRef.current += shortfall;
      inner.style.paddingBottom = `${Math.ceil(anchorBottomReserveRef.current)}px`;
      scroller.setAttribute(
        "data-thread-anchor-reserve",
        String(Math.round(anchorBottomReserveRef.current))
      );
      scroller.scrollTop = plan.targetOffset;
    }
  }, [ancestors, active]);

  // Fetch main note engagements (replies, reactions, reposts, zaps) filtered by social graph
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    setLoadingReplies(true);

    const applyRaw = async (rawEvents: NostrEvent[]) => {
      if (cancelled || rawEvents.length === 0) return;
      const actors: string[] = [];
      for (const ev of rawEvents) {
        const actor = extractEngagementActorPubkey(ev);
        if (actor) actors.push(actor);
      }
      const allowed = await graphClient.filterSocialGraphPubKeys(actors);
      if (cancelled) return;
      const summaries = summarizeNoteEngagements(
        [normalizedEventId],
        rawEvents,
        normalizedViewer,
        (pk) => allowed.has(pk)
      );
      const summary = summaries.get(normalizedEventId);
      if (!summary) return;
      if (summary.replyEvents.length > 0) {
        primeKnownEvents(summary.replyEvents);
      }

      // Hydrate reply authors BEFORE committing replies so every row paints with real name/distance immediately
      const replyAuthorUpdates =
        summary.replyEvents.length > 0
          ? await hydrateAuthorSummaries(summary.replyEvents.map((ev) => ev.pubkey))
          : {};
      if (cancelled) return;

      const merged = updateSharedNoteEngagement(normalizedEventId, summary);
      if (Object.keys(replyAuthorUpdates).length > 0) {
        setResolvedAuthors((prev) => ({ ...prev, ...replyAuthorUpdates }));
      }
      setEngagements((prev) => ({
        ...prev,
        [normalizedEventId]: mergeNoteEngagement(prev[normalizedEventId], merged),
      }));
    };

    const req = fetchNoteEngagementEvents([normalizedEventId], {
      limit: 180,
      timeoutMs: 4_000,
      onUpdate: (evs) => {
        void applyRaw(evs);
      },
    });

    void req.promise.then(async (evs) => {
      await applyRaw(evs);
      if (!cancelled) setLoadingReplies(false);
    });

    return () => {
      cancelled = true;
      req.cancel();
    };
  }, [normalizedEventId, normalizedViewer, ready, currentUser, graphVersion, hydrateAuthorSummaries]);

  const mainEngagement = engagements[normalizedEventId] ?? EMPTY_NOTE_ENGAGEMENT;

  // Fetch engagement stats for ancestor & reply cards so every card shows live counts
  const queriedSubEngagementIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    queriedSubEngagementIdsRef.current.clear();
  }, [normalizedEventId, currentUser, graphVersion]);

  useEffect(() => {
    if (!ready) return;
    const candidateIds: string[] = [];
    for (const ev of ancestors) candidateIds.push(ev.id.toLowerCase());
    for (const ev of mainEngagement.replyEvents) candidateIds.push(ev.id.toLowerCase());

    const missing = candidateIds.filter(
      (id) => id !== normalizedEventId && !queriedSubEngagementIdsRef.current.has(id)
    );
    if (missing.length === 0) return;
    const batch = missing.slice(0, 20);
    for (const id of batch) queriedSubEngagementIdsRef.current.add(id);

    let cancelled = false;
    const applyBatch = async (rawEvents: NostrEvent[]) => {
      if (cancelled || rawEvents.length === 0) return;
      const actors: string[] = [];
      for (const ev of rawEvents) {
        const actor = extractEngagementActorPubkey(ev);
        if (actor) actors.push(actor);
      }
      const allowed = await graphClient.filterSocialGraphPubKeys(actors);
      if (cancelled) return;
      const summaries = summarizeNoteEngagements(
        batch,
        rawEvents,
        normalizedViewer,
        (pk) => allowed.has(pk)
      );
      setEngagements((prev) => {
        const next = { ...prev };
        for (const [id, summary] of summaries) {
          next[id] = mergeNoteEngagement(prev[id], summary);
        }
        return next;
      });
    };

    const req = fetchNoteEngagementEvents(batch, {
      limit: 120,
      timeoutMs: 3_000,
      onUpdate: (evs) => {
        void applyBatch(evs);
      },
    });
    void req.promise.then((evs) => applyBatch(evs));

    return () => {
      cancelled = true;
      req.cancel();
    };
  }, [ancestors, mainEngagement.replyEvents, normalizedEventId, normalizedViewer, ready]);

  // Batch-resolve any remaining author metadata (e.g., main note if not already cached)
  useEffect(() => {
    let cancelled = false;
    void hydrateAuthorSummaries([
      authorHint,
      mainEvent?.pubkey,
      ...ancestors.map((ev) => ev.pubkey),
      ...mainEngagement.replyEvents.map((ev) => ev.pubkey),
    ]).then((updates) => {
      if (!cancelled && Object.keys(updates).length > 0) {
        setResolvedAuthors((prev) => ({ ...prev, ...updates }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [authorHint, mainEvent, ancestors, mainEngagement.replyEvents, graphVersion, hydrateAuthorSummaries]);

  // Live kind-0 author profile updates
  useEffect(() => {
    return graphClient.subscribeProfiles((profile) => {
      if (!resolvedAuthorKeysRef.current.has(profile.pubKey)) return;
      setResolvedAuthors((prev) => {
        const cur = prev[profile.pubKey];
        if (!cur) return prev;
        return {
          ...prev,
          [profile.pubKey]: {
            ...cur,
            name: profile.name || cur.name,
            nip05: profile.nip05 ?? cur.nip05,
            picture: profile.picture ?? cur.picture,
          },
        };
      });
    });
  }, []);

  // Stable social-graph closeness sorting for replies (closest friends first, latched per reply)
  const rankedReplies = useMemo(() => {
    const list = mainEngagement.replyEvents;
    if (list.length <= 1) return list;
    const rankOf = (ev: NostrEvent): number => {
      const id = ev.id.toLowerCase();
      const latched = replyOrderRef.current.get(id);
      if (latched !== undefined) return latched;
      const pk = ev.pubkey.toLowerCase();
      const meta = resolvedAuthors[pk];
      const rank =
        normalizedViewer && pk === normalizedViewer ? -1 : (meta?.distance ?? 1000);
      if (meta !== undefined || (normalizedViewer && pk === normalizedViewer)) {
        replyOrderRef.current.set(id, rank);
      }
      return rank;
    };
    return [...list].sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
      return b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id);
    });
  }, [mainEngagement.replyEvents, resolvedAuthors, normalizedViewer]);

  // Lock already-painted visible replies in place (iris-social's `presentThreadReplies`)
  // so streaming relay updates never reshuffle rows under the reader.
  useLayoutEffect(() => {
    const listEl = replyListRef.current;
    const scroller = localScrollRef.current;
    let protectedCount = replyPresentationRef.current.shown.length;
    if (active && listEl && listEl.children.length > 0) {
      const bottom = Math.min(
        window.innerHeight,
        scroller?.getBoundingClientRect().bottom ?? Infinity
      );
      let first = 0;
      let end = listEl.children.length;
      while (first < end) {
        const mid = Math.floor((first + end) / 2);
        if (listEl.children[mid].getBoundingClientRect().top < bottom) {
          first = mid + 1;
        } else {
          end = mid;
        }
      }
      protectedCount = first;
    }

    const next = presentThreadReplies(
      replyPresentationRef.current,
      rankedReplies,
      protectedCount,
      normalizedViewer
    );
    const prev = replyPresentationRef.current;
    const sameShown =
      prev.shown.length === next.shown.length &&
      prev.shown.every((ev, idx) => ev.id === next.shown[idx].id);
    const sameHeld =
      prev.held.size === next.held.size &&
      Array.from(next.held).every((id) => prev.held.has(id));
    if (!sameShown || !sameHeld) {
      replyPresentationRef.current = next;
      setReplyPresentation(next);
    }
  }, [rankedReplies, normalizedViewer, active]);

  const handleShowHeldReplies = useCallback(() => {
    const next: ThreadReplyPresentation = { shown: rankedReplies.slice(), held: new Set() };
    replyPresentationRef.current = next;
    setReplyPresentation(next);
  }, [rankedReplies]);

  const sortedReplies = replyPresentation.shown;
  const heldReplyCount = replyPresentation.held.size;

  const handleLike = useCallback(
    (targetEvent: NostrEvent, content = "+", emojiTag?: string[]) => {
      if (!canWrite || !onLikePost || !normalizedViewer) {
        onRequireSignIn?.();
        return;
      }
      const normalizedContent = content.trim() || "+";
      const noteId = targetEvent.id.toLowerCase();
      const display = extractReactionDisplay(
        normalizedContent,
        emojiTag ? [emojiTag] : undefined
      );
      const incoming: NoteEngagementSummary = {
        ...EMPTY_NOTE_ENGAGEMENT,
        reactionCount: 1,
        viewerReacted: true,
        viewerReactionContent: normalizedContent === "+" ? undefined : normalizedContent,
        viewerReactionShortcode: display.kind === "custom-emoji" ? display.shortcode : undefined,
        viewerReactionEmojiUrl: display.kind === "custom-emoji" ? display.url : undefined,
        reactionAuthors: [normalizedViewer],
      };
      const merged = updateSharedNoteEngagement(noteId, incoming);
      setEngagements((prev) => ({
        ...prev,
        [noteId]: mergeNoteEngagement(prev[noteId], merged),
      }));
      void onLikePost(targetEvent, normalizedContent, emojiTag).catch(() => {});
    },
    [canWrite, onLikePost, normalizedViewer, onRequireSignIn]
  );

  const handleRepost = useCallback(
    (targetEvent: NostrEvent) => {
      if (!canWrite || !onRepostPost || !normalizedViewer) {
        onRequireSignIn?.();
        return;
      }
      const noteId = targetEvent.id.toLowerCase();
      const incoming: NoteEngagementSummary = {
        ...EMPTY_NOTE_ENGAGEMENT,
        repostCount: 1,
        viewerReposted: true,
        repostAuthors: [normalizedViewer],
      };
      const merged = updateSharedNoteEngagement(noteId, incoming);
      setEngagements((prev) => ({
        ...prev,
        [noteId]: mergeNoteEngagement(prev[noteId], merged),
      }));
      void onRepostPost(targetEvent).catch(() => {});
    },
    [canWrite, onRepostPost, normalizedViewer, onRequireSignIn]
  );

  const handleZap = useCallback((targetEvent: NostrEvent, author?: ThreadAuthorMeta) => {
    setZapTarget({
      recipientPubKey: targetEvent.pubkey.toLowerCase(),
      recipientName: author?.name,
      recipientNip05: author?.nip05,
      recipientPicture: author?.picture,
      recipientDistance: author?.distance,
      recipientMutualCount: author?.mutualCount,
      targetEvent,
    });
  }, []);

  const handleZapPaid = useCallback((amountSats: number, paidTarget: ZapModalTarget) => {
    const noteId = paidTarget.targetEvent?.id?.toLowerCase();
    if (!noteId) return;
    setEngagements((prev) => {
      const cur = prev[noteId] ?? getCachedNoteEngagement(noteId) ?? EMPTY_NOTE_ENGAGEMENT;
      const incoming: NoteEngagementSummary = {
        ...EMPTY_NOTE_ENGAGEMENT,
        zapCount: cur.zapCount + 1,
        zapSats: cur.zapSats + amountSats,
        viewerZapped: true,
      };
      const merged = updateSharedNoteEngagement(noteId, incoming);
      return {
        ...prev,
        [noteId]: mergeNoteEngagement(cur, merged),
      };
    });
  }, []);

  const handleReplyButtonClick = useCallback(
    (targetEvent: NostrEvent) => {
      if (targetEvent.id.toLowerCase() === normalizedEventId) {
        if (canWrite) {
          replyInputRef.current?.focus();
        } else {
          onRequireSignIn?.();
        }
      } else {
        onOpenThread(targetEvent);
      }
    },
    [normalizedEventId, canWrite, onRequireSignIn, onOpenThread]
  );

  const handleSubmitReply = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!mainEvent || replySubmitting) return;
      const trimmed = replyDraft.trim();
      if (!trimmed) return;
      if (!canWrite || !onReplyPost) {
        onRequireSignIn?.();
        return;
      }
      setReplyDraft("");
      setReplySubmitting(true);
      try {
        const signed = await onReplyPost(mainEvent, trimmed);
        if (signed) {
          primeKnownEvent(signed);
          const merged = updateSharedNoteEngagement(normalizedEventId, {
            ...EMPTY_NOTE_ENGAGEMENT,
            replyCount: 1,
            replyEvents: [signed],
          });
          setEngagements((prev) => ({
            ...prev,
            [normalizedEventId]: mergeNoteEngagement(prev[normalizedEventId], merged),
          }));
        }
      } catch {
        setReplyDraft(trimmed);
      } finally {
        setReplySubmitting(false);
      }
    },
    [mainEvent, replySubmitting, replyDraft, canWrite, onReplyPost, onRequireSignIn, normalizedEventId]
  );

  const handleOpenMedia = useCallback((items: MediaModalItem[], index: number) => {
    if (items.length === 0) return;
    setMediaModal({ items, index });
  }, []);

  const irisFallbackUrl = useMemo(() => {
    if (mainEvent) return buildIrisNoteUrl(mainEvent);
    try {
      return `https://social.iris.to/${nip19.noteEncode(normalizedEventId)}`;
    } catch {
      return `https://social.iris.to/${normalizedEventId}`;
    }
  }, [mainEvent, normalizedEventId]);

  const replyCount = Math.max(mainEngagement.replyCount, sortedReplies.length);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Sticky Thread Header (constant single-row height so reply count never shifts layout) */}
      <div
        data-testid="thread-sticky-header"
        data-sheet-handle="true"
        onClick={(e) => {
          if ((e.target as HTMLElement | null)?.closest("button, a")) return;
          localScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        }}
        title="Scroll to top"
        className="shrink-0 h-[50px] flex items-center justify-between gap-2 px-3 border-b border-slate-700/55 cursor-pointer select-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            data-testid="card-back-btn"
            onClick={onBack}
            aria-label="Go back"
            title="Back"
            className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
                clipRule="evenodd"
              />
            </svg>
          </button>
          <div className="flex items-baseline gap-1.5 min-w-0">
            <span className="text-sm font-semibold text-white leading-tight">Thread</span>
            {replyCount > 0 && (
              <span className="text-[11px] text-slate-400 leading-tight tabular-nums truncate">
                · {replyCount} {replyCount === 1 ? "reply" : "replies"}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <a
            href={irisFallbackUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open thread on Iris"
            title="Open on social.iris.to"
            className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-violet-300 hover:bg-slate-800/80 transition-colors"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
                clipRule="evenodd"
              />
            </svg>
          </a>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
              aria-label="Close thread"
              title="Close (Esc)"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Thread Body */}
      <div
        ref={setCombinedScrollRef}
        data-testid="thread-scroll-body"
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-3.5 py-3"
      >
        <div ref={innerContentRef} className="flex flex-col gap-2.5">
        {loadingMain && !mainEvent ? (
          <div className="rounded-xl glass-card p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-full bg-slate-700/60 animate-pulse" />
              <div className="h-3 w-28 rounded bg-slate-700/60 animate-pulse" />
            </div>
            <div className="h-3 w-full rounded bg-slate-700/45 animate-pulse" />
            <div className="h-3 w-4/5 rounded bg-slate-700/45 animate-pulse" />
          </div>
        ) : !mainEvent ? (
          <div
            data-testid="thread-not-found"
            className="rounded-xl glass-card p-4 flex flex-col gap-2.5 text-xs text-slate-300"
          >
            <div>Post not found on connected relays.</div>
            <a
              href={irisFallbackUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="self-start inline-flex items-center gap-1 px-3 py-1.5 rounded-full glass-btn-primary text-xs font-medium"
            >
              <span>Open on Iris</span>
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                <path
                  fillRule="evenodd"
                  d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
                  clipRule="evenodd"
                />
              </svg>
            </a>
          </div>
        ) : (
          <>
            {/* Ancestors */}
            {ancestors.length > 0 && (
              <div data-testid="thread-ancestors" className="flex flex-col">
                {ancestors.map((ancestor, ancestorIdx) => {
                  const id = ancestor.id.toLowerCase();
                  const pk = ancestor.pubkey.toLowerCase();
                  return (
                    <ThreadNoteCard
                      key={id}
                      event={ancestor}
                      author={resolvedAuthors[pk]}
                      variant="ancestor"
                      engagement={engagements[id]}
                      showConnectorBelow={true}
                      showEmbeds={shouldRenderThreadContextEmbeds(ancestorIdx, ancestors.length)}
                      onOpenThread={onOpenThread}
                      onReplyClick={handleReplyButtonClick}
                      onLike={handleLike}
                      onRepost={handleRepost}
                      onZap={handleZap}
                      onOpenMedia={handleOpenMedia}
                    />
                  );
                })}
              </div>
            )}

            {/* Main focused post */}
            <div ref={mainNoteWrapRef}>
              <ThreadNoteCard
                event={mainEvent}
                author={resolvedAuthors[mainEvent.pubkey.toLowerCase()]}
                variant="main"
                engagement={mainEngagement}
                onReplyClick={handleReplyButtonClick}
                onLike={handleLike}
                onRepost={handleRepost}
                onZap={handleZap}
                onOpenMedia={handleOpenMedia}
              />
            </div>

            {/* Reply Composer */}
            <div
              data-testid="thread-reply-composer"
              className="pt-1 border-t border-slate-800/75"
            >
              {canWrite ? (
                <form onSubmit={(e) => void handleSubmitReply(e)} className="flex items-center gap-1.5">
                  <input
                    ref={replyInputRef}
                    type="text"
                    data-testid="thread-reply-input"
                    aria-label="Reply to post"
                    placeholder="Write a reply…"
                    value={replyDraft}
                    onChange={(e) => setReplyDraft(e.target.value)}
                    maxLength={500}
                    className="min-w-0 flex-1 rounded-full glass-input px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-400"
                  />
                  <button
                    type="submit"
                    data-testid="thread-reply-send"
                    disabled={!replyDraft.trim() || replySubmitting}
                    aria-label="Send reply"
                    className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                      <path d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z" />
                    </svg>
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={onRequireSignIn}
                  className="text-xs font-medium text-violet-300 hover:text-violet-200 transition-colors cursor-pointer py-0.5 select-none"
                >
                  Sign in to reply
                </button>
              )}
            </div>

            {/* Replies */}
            {heldReplyCount > 0 && (
              <button
                type="button"
                data-testid="thread-show-held-replies"
                onClick={handleShowHeldReplies}
                className="self-center px-3 py-1 rounded-full glass-btn-primary text-[11px] font-medium cursor-pointer select-none"
              >
                Show {heldReplyCount} more {heldReplyCount === 1 ? "reply" : "replies"}
              </button>
            )}
            <div ref={replyListRef} data-testid="thread-replies" className="flex flex-col gap-2">
              {sortedReplies.length > 0 ? (
                sortedReplies.map((reply) => {
                  const id = reply.id.toLowerCase();
                  const pk = reply.pubkey.toLowerCase();
                  return (
                    <ThreadNoteCard
                      key={id}
                      event={reply}
                      author={resolvedAuthors[pk]}
                      variant="reply"
                      engagement={engagements[id]}
                      onOpenThread={onOpenThread}
                      onReplyClick={handleReplyButtonClick}
                      onLike={handleLike}
                      onRepost={handleRepost}
                      onZap={handleZap}
                      onOpenMedia={handleOpenMedia}
                    />
                  );
                })
              ) : loadingReplies ? (
                <div className="min-h-[20px] text-[11px] text-slate-400 py-1 select-none">
                  {showLoadingRepliesIndicator ? "Loading replies…" : ""}
                </div>
              ) : (
                <div className="min-h-[20px] text-[11px] text-slate-500 py-1 select-none">
                  No replies from your social graph yet.
                </div>
              )}
            </div>
          </>
        )}
        </div>
      </div>

      <MediaModal
        open={mediaModal !== null}
        items={mediaModal?.items ?? []}
        index={mediaModal?.index ?? 0}
        onClose={() => setMediaModal(null)}
        onIndexChange={(idx) => setMediaModal((prev) => (prev ? { ...prev, index: idx } : null))}
      />

      <ZapModal
        open={zapTarget !== null}
        target={zapTarget}
        onClose={() => setZapTarget(null)}
        onPaid={handleZapPaid}
      />
    </div>
  );
};

export default ThreadCard;
