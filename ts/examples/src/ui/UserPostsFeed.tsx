import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import { Avatar } from "./Avatar";
import { DistancePill } from "./Badge";
import ProxyImg from "./ProxyImg";
import { UserName } from "./UserName";
import { useHorizontalWheelScroll, useInfiniteScrollSentinel } from "../hooks/useInfiniteScroll";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
import {
  fetchEventById,
  fetchEventsByIds,
  fetchUserPostsPage,
  subscribeLocalPostedNotes,
} from "../utils/liveNostr";
import {
  buildIrisNoteUrl,
  eventHasMedia,
  extractEmbeddedRepostEvent,
  extractImetaMedia,
  extractReferencedEventId,
  formatRelativeNoteTime,
  isReplyEvent,
  mergeNoteMedia,
  parseNoteContent,
} from "../utils/noteParser";
import { graphClient } from "../worker/graphClient";

const INITIAL_NOTES_PAGE_SIZE = 20;
const NEXT_NOTES_PAGE_SIZE = 24;
const INITIAL_INTERACTION_PAGE_SIZE = 16;
const NEXT_INTERACTION_PAGE_SIZE = 20;
const MAX_CACHED_PROFILES = 20;
const MAX_CACHED_TARGETS = 300;
const MAX_CONSECUTIVE_EMPTY_FILTER_PAGES = 3;

const NOTES_KINDS = [1, 20, 21, 22] as const;
const REPOST_KINDS = [6, 16] as const;
const LIKE_KINDS = [7] as const;

export type ProfileFeedTab = "posts" | "replies" | "reposts" | "media" | "likes";

const PROFILE_FEED_TABS: readonly { id: ProfileFeedTab; label: string }[] = [
  { id: "posts", label: "Posts" },
  { id: "replies", label: "Replies" },
  { id: "reposts", label: "Reposts" },
  { id: "media", label: "Media" },
  { id: "likes", label: "Likes" },
];

type FeedStreamKey = "notes" | "reposts" | "likes";

function tabToStream(tab: ProfileFeedTab): FeedStreamKey {
  if (tab === "reposts") return "reposts";
  if (tab === "likes") return "likes";
  return "notes";
}

function streamKinds(stream: FeedStreamKey): readonly number[] {
  if (stream === "reposts") return REPOST_KINDS;
  if (stream === "likes") return LIKE_KINDS;
  return NOTES_KINDS;
}

export interface FocusedPostRequest {
  pubKey: string;
  eventId?: string;
  event?: NostrEvent;
  seq: number;
}

export interface PostAuthorMeta {
  name?: string;
  nip05?: string;
  picture?: string;
  distance?: number;
  mutualCount?: number;
}

interface StreamBucket {
  events: NostrEvent[];
  oldestTs: number | null;
  hasMore: boolean;
  loaded: boolean;
}

type ProfileBuckets = Record<FeedStreamKey, StreamBucket>;

function createEmptyBucket(): StreamBucket {
  return { events: [], oldestTs: null, hasMore: true, loaded: false };
}

function createEmptyProfileBuckets(): ProfileBuckets {
  return {
    notes: createEmptyBucket(),
    reposts: createEmptyBucket(),
    likes: createEmptyBucket(),
  };
}

const profileFeedCache = new Map<string, ProfileBuckets>();
const targetEventCache = new Map<string, NostrEvent>();

function getOrCreateProfileBuckets(pubKey: string): ProfileBuckets {
  const existing = profileFeedCache.get(pubKey);
  if (existing) {
    profileFeedCache.delete(pubKey);
    profileFeedCache.set(pubKey, existing);
    return existing;
  }
  if (profileFeedCache.size >= MAX_CACHED_PROFILES) {
    const oldest = profileFeedCache.keys().next().value;
    if (oldest !== undefined) profileFeedCache.delete(oldest);
  }
  const fresh = createEmptyProfileBuckets();
  profileFeedCache.set(pubKey, fresh);
  return fresh;
}

function cacheTargetEvent(ev: NostrEvent): void {
  const id = ev.id.toLowerCase();
  if (targetEventCache.has(id)) {
    targetEventCache.delete(id);
  } else if (targetEventCache.size >= MAX_CACHED_TARGETS) {
    const oldest = targetEventCache.keys().next().value;
    if (oldest !== undefined) targetEventCache.delete(oldest);
  }
  targetEventCache.set(id, ev);
}

function mergeSortedEvents(existing: NostrEvent[], incoming: NostrEvent[]): NostrEvent[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, NostrEvent>();
  for (const ev of existing) byId.set(ev.id.toLowerCase(), ev);
  for (const ev of incoming) byId.set(ev.id.toLowerCase(), ev);
  return Array.from(byId.values()).sort((a, b) =>
    b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
  );
}

interface PostContextBadge {
  kind: "repost" | "like";
  emoji?: string;
  createdAt: number;
}

interface UserPostItemProps {
  event: NostrEvent;
  author?: PostAuthorMeta;
  highlighted?: boolean;
  contextBadge?: PostContextBadge;
}

const UserPostItem: React.FC<UserPostItemProps> = React.memo(
  ({ event, author, highlighted = false, contextBadge }) => {
    const [expanded, setExpanded] = useState(highlighted);
    useEffect(() => {
      if (highlighted) setExpanded(true);
    }, [highlighted]);

    const parsed = useMemo(() => parseNoteContent(event.content), [event.content]);
    const media = useMemo(
      () => mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)),
      [parsed.media, event.tags]
    );
    const isReply = useMemo(() => isReplyEvent(event.tags), [event.tags]);
    const irisUrl = useMemo(() => buildIrisNoteUrl(event), [event.id, event.pubkey, event.kind]);
    const timeLabel = useMemo(() => formatRelativeNoteTime(event.created_at), [event.created_at]);
    const authorPubKey = event.pubkey.toLowerCase();
    const authorNpub = useMemo(() => {
      try {
        return nip19.npubEncode(authorPubKey);
      } catch {
        return authorPubKey;
      }
    }, [authorPubKey]);

    const plainTextLength = useMemo(
      () =>
        parsed.segments.reduce((acc, seg) => {
          if (seg.type === "text") return acc + seg.text.length;
          if (seg.type === "link") return acc + seg.label.length;
          if (seg.type === "hashtag") return acc + seg.tag.length + 1;
          return acc + 12;
        }, 0),
      [parsed.segments]
    );
    const lineBreaks = useMemo(
      () =>
        parsed.segments.reduce(
          (acc, seg) => acc + (seg.type === "text" ? (seg.text.match(/\n/g)?.length ?? 0) : 0),
          0
        ),
      [parsed.segments]
    );
    const canCollapse = plainTextLength > 260 || lineBreaks >= 5;

    return (
      <article
        data-testid="profile-post-item"
        data-post-id={event.id.toLowerCase()}
        data-focused={highlighted ? "true" : undefined}
        className={`rounded-xl glass-card p-3 flex flex-col gap-2 text-xs transition-all duration-300 ${
          highlighted
            ? "ring-2 ring-violet-400/80 bg-violet-500/15"
            : "[content-visibility:auto] [contain-intrinsic-size:auto_136px]"
        }`}
      >
        {contextBadge && (
          <div className="flex items-center gap-1.5 text-[10.5px] text-slate-400 -mb-0.5">
            {contextBadge.kind === "repost" ? (
              <>
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  className="w-3 h-3 text-emerald-400 shrink-0"
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    d="M15.312 11.424a5.5 5.5 0 01-9.201 2.466l-.312-.311h2.433a.75.75 0 000-1.5H3.989a.75.75 0 00-.75.75v4.242a.75.75 0 001.5 0v-2.43l.31.31a7 7 0 0011.712-3.138.75.75 0 00-1.449-.39zm1.23-3.723a.75.75 0 00.219-.53V2.929a.75.75 0 00-1.5 0V5.36l-.31-.31A7 7 0 003.239 8.188a.75.75 0 101.448.389A5.5 5.5 0 0113.89 6.11l.311.31h-2.432a.75.75 0 000 1.5h4.243a.75.75 0 00.53-.219z"
                    clipRule="evenodd"
                  />
                </svg>
                <span>Reposted</span>
              </>
            ) : (
              <>
                {contextBadge.emoji ? (
                  <span className="leading-none text-[11px]">{contextBadge.emoji}</span>
                ) : (
                  <svg
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className="w-3 h-3 text-rose-400 shrink-0"
                    aria-hidden="true"
                  >
                    <path d="M9.653 16.915l-.005-.003-.019-.01a20.759 20.759 0 01-1.162-.682 22.045 22.045 0 01-2.582-1.9C4.045 12.733 2 10.352 2 7.5a4.5 4.5 0 018-2.828A4.5 4.5 0 0118 7.5c0 2.852-2.044 5.233-3.885 6.82a22.049 22.049 0 01-3.744 2.582l-.019.01-.005.003h-.002a.739.739 0 01-.69.001l-.002-.001z" />
                  </svg>
                )}
                <span>{contextBadge.emoji ? "Reacted" : "Liked"}</span>
              </>
            )}
            <span className="text-slate-500">· {formatRelativeNoteTime(contextBadge.createdAt)}</span>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
          <Link
            to={`/${authorNpub}`}
            data-testid="profile-post-author"
            onMouseEnter={() => setHoveredGraphUser(authorPubKey)}
            onMouseLeave={() => clearHoveredGraphUser(authorPubKey)}
            className="flex items-center gap-1.5 min-w-0 flex-1 group"
          >
            <Avatar
              width={22}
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
              className="text-xs min-w-0 truncate group-hover:underline"
            />
            {author?.distance !== undefined && (
              <DistancePill
                distance={author.distance}
                followedByFriendsCount={author.mutualCount}
                testId="profile-post-distance"
              />
            )}
          </Link>

          <div className="flex items-center gap-1.5 shrink-0">
            {isReply && (
              <span className="px-1.5 py-0.5 rounded-full bg-slate-800/70 border border-slate-700/60 text-[10px] text-slate-300">
                Reply
              </span>
            )}
            <a
              href={irisUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-slate-200 transition-colors"
              title={new Date(event.created_at * 1000).toLocaleString()}
            >
              {timeLabel}
            </a>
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

        {parsed.segments.length > 0 && (
          <div className="flex flex-col gap-1">
            <div
              className={`leading-[19px] text-slate-200/95 whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${
                canCollapse && !expanded ? "line-clamp-5 overflow-hidden" : ""
              }`}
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
                    // fallback to original bech32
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
            {canCollapse && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="self-start text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
              >
                {expanded ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        )}

        {media.length > 0 && (
          <div className={`grid gap-1.5 ${media.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
            {media.map((item) =>
              item.kind === "image" ? (
                <a
                  key={item.url}
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50"
                >
                  <ProxyImg
                    src={item.url}
                    width={320}
                    square={false}
                    alt=""
                    className="w-full max-h-52 object-cover block"
                  />
                </a>
              ) : (
                <video
                  key={item.url}
                  src={item.url}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full max-h-52 rounded-lg bg-black/50 border border-slate-700/50"
                />
              )
            )}
          </div>
        )}
      </article>
    );
  }
);

interface FeedDisplayItem {
  key: string;
  event: NostrEvent;
  contextBadge?: PostContextBadge;
}

interface UserPostsFeedProps {
  pubKey: string;
  author?: PostAuthorMeta;
  focusedPost?: FocusedPostRequest | null;
}

export const UserPostsFeed: React.FC<UserPostsFeedProps> = ({
  pubKey,
  author,
  focusedPost = null,
}) => {
  const normalizedPubKey = pubKey.toLowerCase();
  const [activeTab, setActiveTab] = useState<ProfileFeedTab>("posts");
  const [buckets, setBuckets] = useState<ProfileBuckets>(() =>
    getOrCreateProfileBuckets(normalizedPubKey)
  );
  const [loadingStreams, setLoadingStreams] = useState<Record<FeedStreamKey, boolean>>({
    notes: false,
    reposts: false,
    likes: false,
  });
  const [resolvingTargets, setResolvingTargets] = useState(false);
  const [targetVersion, setTargetVersion] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [pinnedForeignEvent, setPinnedForeignEvent] = useState<{
    seq: number;
    event: NostrEvent;
  } | null>(null);
  const [autoFetchPaused, setAutoFetchPaused] = useState(false);
  const [resolvedAuthors, setResolvedAuthors] = useState<Record<string, PostAuthorMeta>>({});

  const sectionRef = useRef<HTMLElement | null>(null);
  const tabsScrollRef = useRef<HTMLElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const activeFetchesRef = useRef<Partial<Record<FeedStreamKey, { cancel: () => void }>>>({});
  const targetFetchRef = useRef<{ cancel: () => void } | null>(null);
  const inFlightStreamsRef = useRef<Record<FeedStreamKey, boolean>>({
    notes: false,
    reposts: false,
    likes: false,
  });
  const profileGenRef = useRef(0);
  const scrolledFocusSeqRef = useRef(0);
  const emptyFilterStreakRef = useRef(0);
  const requestedTargetIdsRef = useRef<Set<string>>(new Set());
  const requestedAuthorPksRef = useRef<Set<string>>(new Set());
  const resolvedAuthorKeysRef = useRef<Set<string>>(new Set());
  const focusedPostRef = useRef<FocusedPostRequest | null>(focusedPost);
  focusedPostRef.current = focusedPost;
  const activeTabRef = useRef<ProfileFeedTab>(activeTab);
  activeTabRef.current = activeTab;

  useHorizontalWheelScroll(tabsScrollRef, true);

  // Sync bucket state when switching profiles
  useEffect(() => {
    profileGenRef.current++;
    for (const key of ["notes", "reposts", "likes"] as const) {
      activeFetchesRef.current[key]?.cancel();
      activeFetchesRef.current[key] = undefined;
      inFlightStreamsRef.current[key] = false;
    }
    targetFetchRef.current?.cancel();
    targetFetchRef.current = null;
    requestedTargetIdsRef.current.clear();
    emptyFilterStreakRef.current = 0;
    setAutoFetchPaused(false);
    setResolvingTargets(false);
    setPinnedForeignEvent(null);
    setLoadingStreams({ notes: false, reposts: false, likes: false });

    const cached = getOrCreateProfileBuckets(normalizedPubKey);
    // If switching due to a live focused post, pick matching tab and seed immediately
    const fp = focusedPostRef.current;
    if (fp && fp.pubKey.toLowerCase() === normalizedPubKey && fp.event) {
      const targetTab: ProfileFeedTab =
        fp.event.kind === 1111 || isReplyEvent(fp.event.tags) ? "replies" : "posts";
      setActiveTab(targetTab);
      if (fp.event.pubkey.toLowerCase() === normalizedPubKey) {
        cached.notes.events = mergeSortedEvents(cached.notes.events, [fp.event]);
      }
    } else {
      setActiveTab("posts");
    }
    setBuckets({
      notes: { ...cached.notes },
      reposts: { ...cached.reposts },
      likes: { ...cached.likes },
    });

    return () => {
      profileGenRef.current++;
      for (const key of ["notes", "reposts", "likes"] as const) {
        activeFetchesRef.current[key]?.cancel();
        activeFetchesRef.current[key] = undefined;
        inFlightStreamsRef.current[key] = false;
      }
      targetFetchRef.current?.cancel();
      targetFetchRef.current = null;
    };
  }, [normalizedPubKey]);

  const countTabMatches = useCallback((tab: ProfileFeedTab, events: NostrEvent[]): number => {
    if (tab === "posts") {
      let c = 0;
      for (const ev of events) if (ev.kind !== 1111 && !isReplyEvent(ev.tags)) c++;
      return c;
    }
    if (tab === "replies") {
      let c = 0;
      for (const ev of events) if (ev.kind === 1111 || isReplyEvent(ev.tags)) c++;
      return c;
    }
    if (tab === "media") {
      let c = 0;
      for (const ev of events) if (eventHasMedia(ev)) c++;
      return c;
    }
    return events.length;
  }, []);

  const loadStreamPage = useCallback(
    (stream: FeedStreamKey, initial: boolean) => {
      const store = getOrCreateProfileBuckets(normalizedPubKey);
      const bucket = store[stream];
      if (inFlightStreamsRef.current[stream]) return;
      if (!initial && !bucket.hasMore) return;

      const myGen = profileGenRef.current;
      inFlightStreamsRef.current[stream] = true;
      setLoadingStreams((prev) => ({ ...prev, [stream]: true }));

      const beforeIds = new Set(bucket.events.map((e) => e.id.toLowerCase()));
      const beforeTabCount =
        tabToStream(activeTabRef.current) === stream
          ? countTabMatches(activeTabRef.current, bucket.events)
          : 0;

      const until =
        !initial && bucket.oldestTs !== null ? bucket.oldestTs - 1 : undefined;
      const limit =
        stream === "notes"
          ? initial
            ? INITIAL_NOTES_PAGE_SIZE
            : NEXT_NOTES_PAGE_SIZE
          : initial
            ? INITIAL_INTERACTION_PAGE_SIZE
            : NEXT_INTERACTION_PAGE_SIZE;

      const req = fetchUserPostsPage(normalizedPubKey, {
        kinds: streamKinds(stream),
        until,
        limit,
        timeoutMs: 3_500,
        onUpdate: (batch) => {
          if (myGen !== profileGenRef.current) return;
          store[stream].events = mergeSortedEvents(store[stream].events, batch);
          setBuckets((prev) => ({
            ...prev,
            [stream]: { ...store[stream] },
          }));
        },
      });
      activeFetchesRef.current[stream] = req;

      void req.promise.then((pageEvents) => {
        if (myGen !== profileGenRef.current) return;
        let newCount = 0;
        let oldest = store[stream].oldestTs;
        for (const ev of pageEvents) {
          const eid = ev.id.toLowerCase();
          if (!beforeIds.has(eid)) {
            beforeIds.add(eid);
            newCount++;
          }
          if (oldest === null || ev.created_at < oldest) {
            oldest = ev.created_at;
          }
        }
        store[stream].events = mergeSortedEvents(store[stream].events, pageEvents);
        store[stream].oldestTs = oldest;
        store[stream].loaded = true;
        store[stream].hasMore = newCount > 0 && pageEvents.length >= Math.min(3, limit);

        if (tabToStream(activeTabRef.current) === stream) {
          const afterTabCount = countTabMatches(activeTabRef.current, store[stream].events);
          if (!initial && afterTabCount <= beforeTabCount && store[stream].hasMore) {
            emptyFilterStreakRef.current += 1;
            if (emptyFilterStreakRef.current >= MAX_CONSECUTIVE_EMPTY_FILTER_PAGES) {
              setAutoFetchPaused(true);
            }
          } else {
            emptyFilterStreakRef.current = 0;
            setAutoFetchPaused(false);
          }
        }

        inFlightStreamsRef.current[stream] = false;
        setLoadingStreams((prev) => ({ ...prev, [stream]: false }));
        setBuckets((prev) => ({
          ...prev,
          [stream]: { ...store[stream] },
        }));
      });
    },
    [normalizedPubKey, countTabMatches]
  );

  // Trigger initial lazy load for the currently selected tab's backing stream
  const activeStream = tabToStream(activeTab);
  const currentBucket = buckets[activeStream];

  useEffect(() => {
    emptyFilterStreakRef.current = 0;
    setAutoFetchPaused(false);
    const store = getOrCreateProfileBuckets(normalizedPubKey);
    if (!store[activeStream].loaded && !inFlightStreamsRef.current[activeStream]) {
      loadStreamPage(activeStream, true);
    }
  }, [normalizedPubKey, activeStream, activeTab, loadStreamPage]);

  // Prepend optimistic local notes posted by this user immediately
  useEffect(() => {
    return subscribeLocalPostedNotes((event) => {
      if (event.kind !== 1 || event.pubkey.toLowerCase() !== normalizedPubKey) return;
      const store = getOrCreateProfileBuckets(normalizedPubKey);
      store.notes.events = mergeSortedEvents(store.notes.events, [event]);
      setBuckets((prev) => ({
        ...prev,
        notes: { ...store.notes },
      }));
    });
  }, [normalizedPubKey]);

  // Inject and focus a specific live post clicked from the Live widget
  useEffect(() => {
    if (!focusedPost || focusedPost.pubKey.toLowerCase() !== normalizedPubKey) {
      setHighlightedId(null);
      setPinnedForeignEvent(null);
      return;
    }
    const targetId = (focusedPost.event?.id ?? focusedPost.eventId)?.toLowerCase() ?? null;
    setHighlightedId(targetId);

    const applyFocusedEvent = (ev: NostrEvent) => {
      const nextTab: ProfileFeedTab =
        ev.kind === 1111 || isReplyEvent(ev.tags) ? "replies" : "posts";
      setActiveTab(nextTab);
      if (ev.pubkey.toLowerCase() === normalizedPubKey) {
        setPinnedForeignEvent(null);
        const store = getOrCreateProfileBuckets(normalizedPubKey);
        store.notes.events = mergeSortedEvents(store.notes.events, [ev]);
        setBuckets((prev) => ({
          ...prev,
          notes: { ...store.notes },
        }));
      } else {
        setPinnedForeignEvent({ seq: focusedPost.seq, event: ev });
      }
    };

    if (focusedPost.event) {
      applyFocusedEvent(focusedPost.event);
      return;
    }

    if (targetId) {
      const store = getOrCreateProfileBuckets(normalizedPubKey);
      const localMatch =
        store.notes.events.find((e) => e.id.toLowerCase() === targetId) ??
        targetEventCache.get(targetId);
      if (localMatch) {
        applyFocusedEvent(localMatch);
        return;
      }

      let cancelled = false;
      const req = fetchEventById(targetId, { timeoutMs: 3_500 });
      void req.promise.then((ev) => {
        if (cancelled || !ev) return;
        cacheTargetEvent(ev);
        applyFocusedEvent(ev);
      });
      return () => {
        cancelled = true;
        req.cancel();
      };
    }
  }, [focusedPost, normalizedPubKey]);

  // Resolve target events for Reposts & Likes in one batched REQ per missing set
  useEffect(() => {
    if (activeTab !== "reposts" && activeTab !== "likes") {
      setResolvingTargets(false);
      return;
    }
    const sourceEvents = activeTab === "reposts" ? buckets.reposts.events : buckets.likes.events;
    const missingIds: string[] = [];
    let embeddedAdded = false;

    for (const ev of sourceEvents) {
      if (activeTab === "likes" && ev.content.trim() === "-") continue;
      if (activeTab === "reposts") {
        const embedded = extractEmbeddedRepostEvent(ev);
        if (embedded) {
          if (!targetEventCache.has(embedded.id)) {
            cacheTargetEvent(embedded);
            embeddedAdded = true;
          }
          continue;
        }
      }
      const refId = extractReferencedEventId(ev.tags);
      if (
        refId &&
        !targetEventCache.has(refId) &&
        !requestedTargetIdsRef.current.has(refId)
      ) {
        requestedTargetIdsRef.current.add(refId);
        missingIds.push(refId);
      }
    }

    if (embeddedAdded) {
      setTargetVersion((v) => v + 1);
    }

    if (missingIds.length === 0) return;

    const myGen = profileGenRef.current;
    setResolvingTargets(true);
    targetFetchRef.current?.cancel();
    const req = fetchEventsByIds(missingIds, {
      timeoutMs: 3_500,
      onUpdate: (foundMap) => {
        if (myGen !== profileGenRef.current) return;
        for (const ev of foundMap.values()) cacheTargetEvent(ev);
        setTargetVersion((v) => v + 1);
      },
    });
    targetFetchRef.current = req;

    void req.promise.then((foundMap) => {
      if (myGen !== profileGenRef.current) return;
      for (const ev of foundMap.values()) cacheTargetEvent(ev);
      setTargetVersion((v) => v + 1);
      setResolvingTargets(false);
    });
  }, [activeTab, buckets.reposts.events, buckets.likes.events]);

  // Compute visible display items for the active tab
  const visibleItems = useMemo<FeedDisplayItem[]>(() => {
    void targetVersion;
    const items: FeedDisplayItem[] = [];
    const seen = new Set<string>();

    if (pinnedForeignEvent && focusedPost && pinnedForeignEvent.seq === focusedPost.seq) {
      const ev = pinnedForeignEvent.event;
      const evTab: ProfileFeedTab =
        ev.kind === 1111 || isReplyEvent(ev.tags) ? "replies" : "posts";
      if (activeTab === evTab) {
        const id = ev.id.toLowerCase();
        seen.add(id);
        items.push({ key: `pin:${id}`, event: ev });
      }
    }

    if (activeTab === "posts") {
      for (const ev of buckets.notes.events) {
        if (ev.kind === 1111 || isReplyEvent(ev.tags)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: id, event: ev });
      }
      return items;
    }

    if (activeTab === "replies") {
      for (const ev of buckets.notes.events) {
        if (ev.kind !== 1111 && !isReplyEvent(ev.tags)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: id, event: ev });
      }
      return items;
    }

    if (activeTab === "media") {
      for (const ev of buckets.notes.events) {
        if (!eventHasMedia(ev)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: id, event: ev });
      }
      return items;
    }

    if (activeTab === "reposts") {
      for (const repostEv of buckets.reposts.events) {
        const embedded = extractEmbeddedRepostEvent(repostEv);
        const refId = embedded?.id ?? extractReferencedEventId(repostEv.tags);
        if (!refId || seen.has(refId)) continue;
        const target = targetEventCache.get(refId) ?? embedded;
        if (!target) continue;
        seen.add(refId);
        items.push({
          key: `repost:${repostEv.id}:${refId}`,
          event: target,
          contextBadge: { kind: "repost", createdAt: repostEv.created_at },
        });
      }
      return items;
    }

    // likes
    for (const likeEv of buckets.likes.events) {
      const content = likeEv.content.trim();
      if (content === "-") continue;
      const refId = extractReferencedEventId(likeEv.tags);
      if (!refId || seen.has(refId)) continue;
      const target = targetEventCache.get(refId);
      if (!target) continue;
      seen.add(refId);
      const customEmoji =
        content &&
        content !== "+" &&
        !/^:[a-z0-9_+-]+:$/i.test(content) &&
        Array.from(content).length <= 4
          ? content
          : undefined;
      items.push({
        key: `like:${likeEv.id}:${refId}`,
        event: target,
        contextBadge: { kind: "like", emoji: customEmoji, createdAt: likeEv.created_at },
      });
    }
    return items;
  }, [activeTab, buckets, targetVersion, pinnedForeignEvent, focusedPost]);

  // Resolve social-graph distance & profile metadata for non-owner post authors (Reposts / Likes)
  useEffect(() => {
    const missingAuthors: string[] = [];
    const syncHits: Record<string, PostAuthorMeta> = {};
    for (const item of visibleItems) {
      const pk = item.event.pubkey.toLowerCase();
      if (pk === normalizedPubKey) continue;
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
        missingAuthors.push(pk);
      }
    }
    if (Object.keys(syncHits).length > 0) {
      setResolvedAuthors((prev) => ({ ...prev, ...syncHits }));
    }
    if (missingAuthors.length === 0) return;

    let cancelled = false;
    void Promise.all(
      missingAuthors.map(async (pk) => {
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
            } satisfies PostAuthorMeta,
          ] as const;
        } catch {
          return null;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const updates: Record<string, PostAuthorMeta> = {};
      for (const entry of entries) {
        if (!entry) continue;
        resolvedAuthorKeysRef.current.add(entry[0]);
        updates[entry[0]] = entry[1];
      }
      if (Object.keys(updates).length > 0) {
        setResolvedAuthors((prev) => ({ ...prev, ...updates }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visibleItems, normalizedPubKey]);

  // O(1) live kind-0 updates for resolved non-owner post authors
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

  // Smoothly scroll focused post into view once rendered inside the ProfileCard scroll container
  useEffect(() => {
    if (!focusedPost || focusedPost.pubKey.toLowerCase() !== normalizedPubKey) return;
    if (scrolledFocusSeqRef.current === focusedPost.seq) return;
    const targetId = (focusedPost.event?.id ?? focusedPost.eventId)?.toLowerCase();
    const root = sectionRef.current;
    if (!root) return;
    if (targetId) {
      const el = root.querySelector(`[data-post-id="${targetId}"]`);
      if (el instanceof HTMLElement) {
        scrolledFocusSeqRef.current = focusedPost.seq;
        requestAnimationFrame(() => {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }
    } else {
      scrolledFocusSeqRef.current = focusedPost.seq;
      requestAnimationFrame(() => {
        root.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }, [focusedPost, normalizedPubKey, visibleItems]);

  const isStreamLoading = loadingStreams[activeStream];
  const initialLoading =
    (!currentBucket.loaded && isStreamLoading && visibleItems.length === 0) ||
    ((activeTab === "reposts" || activeTab === "likes") &&
      resolvingTargets &&
      visibleItems.length === 0);

  const handleLoadMore = useCallback(() => {
    loadStreamPage(activeStream, false);
  }, [activeStream, loadStreamPage]);

  useInfiniteScrollSentinel({
    sentinelRef,
    enabled:
      currentBucket.hasMore &&
      currentBucket.loaded &&
      !initialLoading &&
      !isStreamLoading &&
      !autoFetchPaused,
    axis: "vertical",
    prefetchPx: 240,
    recheckKey: `${normalizedPubKey}:${activeTab}:${visibleItems.length}:${currentBucket.events.length}:${isStreamLoading ? 1 : 0}`,
    onLoadMore: handleLoadMore,
  });

  const emptyMessage =
    activeTab === "replies"
      ? "No recent replies found."
      : activeTab === "reposts"
        ? "No recent reposts found."
        : activeTab === "media"
          ? "No recent media posts found."
          : activeTab === "likes"
            ? "No recent likes found."
            : "No recent posts found.";

  return (
    <section
      ref={sectionRef}
      data-testid="profile-posts-section"
      aria-label="Profile feeds"
      className="flex flex-col gap-2 pt-2.5 border-t border-slate-800/75"
    >
      <nav
        ref={tabsScrollRef}
        role="tablist"
        aria-label="Profile feeds"
        data-testid="profile-feed-tabs"
        className="flex items-center gap-1 overflow-x-auto overscroll-x-contain no-scrollbar py-0.5"
      >
        {PROFILE_FEED_TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`profile-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? "bg-violet-500/25 border-violet-400/55 text-white"
                  : "bg-slate-800/45 border-slate-700/50 text-slate-400 hover:text-slate-200 hover:bg-slate-800/75"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      {initialLoading ? (
        <div className="flex flex-col gap-2">
          <div className="rounded-xl glass-card p-3 flex flex-col gap-2">
            <div className="h-2.5 w-24 rounded bg-slate-700/50 animate-pulse" />
            <div className="h-3 w-full rounded bg-slate-700/40 animate-pulse" />
            <div className="h-3 w-3/4 rounded bg-slate-700/40 animate-pulse" />
          </div>
          <div className="rounded-xl glass-card p-3 flex flex-col gap-2">
            <div className="h-2.5 w-20 rounded bg-slate-700/50 animate-pulse" />
            <div className="h-3 w-5/6 rounded bg-slate-700/40 animate-pulse" />
          </div>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="flex items-center justify-between gap-2 text-xs text-slate-500 py-1">
          <span>{emptyMessage}</span>
          {currentBucket.hasMore && (
            <button
              type="button"
              onClick={() => {
                emptyFilterStreakRef.current = 0;
                setAutoFetchPaused(false);
                loadStreamPage(activeStream, false);
              }}
              className="text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer shrink-0"
            >
              {isStreamLoading ? "Loading…" : "Search older"}
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleItems.map((item) => {
            const pk = item.event.pubkey.toLowerCase();
            const itemAuthor = pk === normalizedPubKey ? author : resolvedAuthors[pk];
            return (
              <UserPostItem
                key={item.key}
                event={item.event}
                author={itemAuthor}
                contextBadge={item.contextBadge}
                highlighted={
                  highlightedId !== null && item.event.id.toLowerCase() === highlightedId
                }
              />
            );
          })}
          {currentBucket.hasMore && (
            <div ref={sentinelRef} className="py-1.5 text-center text-[11px] text-slate-500">
              {isStreamLoading ? (
                "Loading older…"
              ) : autoFetchPaused ? (
                <button
                  type="button"
                  onClick={() => {
                    emptyFilterStreakRef.current = 0;
                    setAutoFetchPaused(false);
                    loadStreamPage(activeStream, false);
                  }}
                  className="text-violet-300 hover:text-violet-200 font-medium cursor-pointer"
                >
                  Load older
                </button>
              ) : null}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
