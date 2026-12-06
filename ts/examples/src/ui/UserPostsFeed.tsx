import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import { Avatar } from "./Avatar";
import { DistancePill } from "./Badge";
import { CustomEmoji, ReactionGlyph } from "./CustomEmoji";
import type { MediaModalItem } from "./MediaModal";
import { NoteEngagementBar } from "./NoteEngagementBar";
import ProxyImg from "./ProxyImg";
import { UserName } from "./UserName";
import type { ZapModalTarget } from "./ZapModal";
import { useHorizontalWheelScroll, useInfiniteScrollSentinel } from "../hooks/useInfiniteScroll";
import { blurhashToDataUrl } from "../utils/blurhash";
import {
  encodeThreadRoutePath,
  hasActiveTextSelection,
  primeKnownEvent,
  shouldIgnorePostCardClick,
} from "../utils/cardRouteStack";
import {
  groupStableFeedPages,
  mergeFeedEventsWithoutViewportShift,
  resolveStableMediaAspectRatio,
} from "../utils/feedStability";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
import {
  fetchEventById,
  fetchEventsByIds,
  fetchNoteEngagementEvents,
  fetchProfileInteractionsPage,
  fetchUserPostsPage,
  subscribeLocalPostedNotes,
} from "../utils/liveNostr";
import {
  EMPTY_NOTE_ENGAGEMENT,
  buildIrisNoteUrl,
  eventHasMedia,
  extractEmbeddedRepostEvent,
  extractEngagementActorPubkey,
  extractImetaMedia,
  extractReactionDisplay,
  extractReferencedEventId,
  formatRelativeNoteTime,
  isReplyEvent,
  mergeNoteEngagement,
  mergeNoteMedia,
  parseNoteContent,
  summarizeNoteEngagements,
  type EngagementNostrEvent,
  type NoteEngagementSummary,
  type ReactionDisplay,
} from "../utils/noteParser";
import { useAppSettings } from "../utils/settings";
import { graphClient } from "../worker/graphClient";

const INITIAL_NOTES_PAGE_SIZE = 20;
const NEXT_NOTES_PAGE_SIZE = 24;
const INITIAL_INTERACTION_PAGE_SIZE = 16;
const NEXT_INTERACTION_PAGE_SIZE = 20;
const MAX_CACHED_PROFILES = 20;
const MAX_CACHED_TARGETS = 300;
const MAX_CACHED_ENGAGEMENTS = 300;
const MAX_QUERIED_ENGAGEMENTS = 600;
const ENGAGEMENT_BATCH_SIZE = 20;
const INITIAL_VISIBLE_REPLIES = 5;
const MAX_CONSECUTIVE_EMPTY_FILTER_PAGES = 3;
const FEED_PAGE_CHUNK_SIZE = 16;
const INITIAL_FEED_COALESCE_MS = 140;

const NOTES_KINDS = [1, 20, 21, 22] as const;
const REPOST_KINDS = [6, 16] as const;
const LIKE_KINDS = [7] as const;

export type ProfileFeedTab = "posts" | "replies" | "reposts" | "media" | "likes" | "you";

const BASE_PROFILE_FEED_TABS: readonly { id: Exclude<ProfileFeedTab, "you">; label: string }[] = [
  { id: "posts", label: "Posts" },
  { id: "replies", label: "Replies" },
  { id: "reposts", label: "Reposts" },
  { id: "media", label: "Media" },
  { id: "likes", label: "Likes" },
];

type FeedStreamKey = "notes" | "reposts" | "likes" | "you";

function tabToStream(tab: ProfileFeedTab): FeedStreamKey {
  if (tab === "reposts") return "reposts";
  if (tab === "likes") return "likes";
  if (tab === "you") return "you";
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
  deferredNewer: NostrEvent[];
  oldestTs: number | null;
  hasMore: boolean;
  loaded: boolean;
}

type ProfileBuckets = Record<FeedStreamKey, StreamBucket> & {
  youViewerPubKey: string | null;
};

function createEmptyBucket(): StreamBucket {
  return { events: [], deferredNewer: [], oldestTs: null, hasMore: true, loaded: false };
}

function createEmptyProfileBuckets(): ProfileBuckets {
  return {
    notes: createEmptyBucket(),
    reposts: createEmptyBucket(),
    likes: createEmptyBucket(),
    you: createEmptyBucket(),
    youViewerPubKey: null,
  };
}

const profileFeedCache = new Map<string, ProfileBuckets>();
const targetEventCache = new Map<string, NostrEvent>();
const engagementCache = new Map<string, NoteEngagementSummary>();
const engagementListeners = new Set<() => void>();
const queriedEngagementIds = new Set<string>();
const queriedThreadReplyIds = new Set<string>();
let activeEngagementScopeKey = "";

function resetEngagementCachesForScope(scopeKey: string): void {
  if (scopeKey === activeEngagementScopeKey) return;
  activeEngagementScopeKey = scopeKey;
  engagementCache.clear();
  queriedEngagementIds.clear();
  queriedThreadReplyIds.clear();
}

async function summarizeSocialGraphEngagements(
  noteIds: readonly string[],
  rawEvents: readonly NostrEvent[],
  viewerPubKey: string | null
): Promise<Map<string, NoteEngagementSummary>> {
  if (rawEvents.length === 0) {
    return summarizeNoteEngagements(noteIds, rawEvents, viewerPubKey, () => false);
  }
  const actors: string[] = [];
  for (const ev of rawEvents) {
    const actor = extractEngagementActorPubkey(ev);
    if (actor) actors.push(actor);
  }
  const allowed = await graphClient.filterSocialGraphPubKeys(actors);
  return summarizeNoteEngagements(noteIds, rawEvents, viewerPubKey, (pk) => allowed.has(pk));
}

function rememberBoundedId(set: Set<string>, id: string, limit: number): void {
  if (!set.has(id) && set.size >= limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

function upsertCachedEngagement(noteId: string, incoming: NoteEngagementSummary): void {
  const id = noteId.toLowerCase();
  const prev = engagementCache.get(id);
  const merged = mergeNoteEngagement(prev, incoming);
  if (engagementCache.has(id)) {
    engagementCache.delete(id);
  } else if (engagementCache.size >= MAX_CACHED_ENGAGEMENTS) {
    const oldest = engagementCache.keys().next().value;
    if (oldest !== undefined) engagementCache.delete(oldest);
  }
  engagementCache.set(id, merged);
}

export function getCachedNoteEngagement(noteId: string): NoteEngagementSummary | undefined {
  return engagementCache.get(noteId.toLowerCase());
}

export function updateSharedNoteEngagement(
  noteId: string,
  incoming: NoteEngagementSummary
): NoteEngagementSummary {
  upsertCachedEngagement(noteId, incoming);
  for (const listener of engagementListeners) listener();
  return engagementCache.get(noteId.toLowerCase()) ?? incoming;
}

function resolveViewerEngagement(
  raw: NoteEngagementSummary | undefined,
  viewerPubKey: string | null
): NoteEngagementSummary {
  if (!raw) return EMPTY_NOTE_ENGAGEMENT;
  if (!viewerPubKey) return raw;
  const viewerReacted = raw.viewerReacted || raw.reactionAuthors.includes(viewerPubKey);
  const viewerReposted = raw.viewerReposted || raw.repostAuthors.includes(viewerPubKey);
  if (viewerReacted === raw.viewerReacted && viewerReposted === raw.viewerReposted) {
    return raw;
  }
  return { ...raw, viewerReacted, viewerReposted };
}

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

const ReplyMiniItem: React.FC<{
  event: EngagementNostrEvent;
  author?: PostAuthorMeta;
  onOpenMedia?: (items: MediaModalItem[], index: number) => void;
  onOpenThread?: (event: NostrEvent) => void;
}> = React.memo(({ event, author, onOpenMedia, onOpenThread }) => {
  const parsed = useMemo(() => parseNoteContent(event.content, event.tags), [event.content, event.tags]);
  const replyMedia = useMemo(
    () => mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)),
    [parsed.media, event.tags]
  );
  const threadPath = useMemo(() => encodeThreadRoutePath(event), [event.id, event.pubkey, event.kind]);
  const timeLabel = useMemo(() => formatRelativeNoteTime(event.created_at), [event.created_at]);
  const authorPubKey = event.pubkey.toLowerCase();
  const authorNpub = useMemo(() => {
    try {
      return nip19.npubEncode(authorPubKey);
    } catch {
      return authorPubKey;
    }
  }, [authorPubKey]);

  const handleReplyClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!onOpenThread) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
      e.preventDefault();
      e.stopPropagation();
      onOpenThread(event);
    },
    [onOpenThread, event]
  );

  return (
    <div
      data-testid="post-reply-item"
      onClick={onOpenThread ? handleReplyClick : undefined}
      className={`flex flex-col gap-1 py-1.5 first:pt-1 border-t border-slate-800/55 first:border-t-0 rounded-lg px-1 -mx-1 transition-colors ${
        onOpenThread ? "cursor-pointer hover:bg-slate-800/45" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-[10.5px] text-slate-400">
        <Link
          to={`/${authorNpub}`}
          onMouseEnter={() => setHoveredGraphUser(authorPubKey)}
          onMouseLeave={() => clearHoveredGraphUser(authorPubKey)}
          className="flex items-center gap-1.5 min-w-0 flex-1 group"
        >
          <Avatar
            width={18}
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
            className="text-[11px] min-w-0 truncate group-hover:underline"
          />
          {author?.distance !== undefined && (
            <DistancePill
              distance={author.distance}
              followedByFriendsCount={author.mutualCount}
            />
          )}
        </Link>
        <Link
          to={threadPath}
          onClick={() => primeKnownEvent(event)}
          className="shrink-0 hover:text-slate-200 transition-colors"
          title={new Date(event.created_at * 1000).toLocaleString()}
        >
          {timeLabel}
        </Link>
      </div>
      {parsed.segments.length > 0 && (
        <div className="text-[11.5px] leading-[17px] text-slate-200/90 whitespace-pre-wrap break-words [overflow-wrap:anywhere] pl-6">
          {parsed.segments.map((seg, i) => {
            if (seg.type === "text") return <React.Fragment key={i}>{seg.text}</React.Fragment>;
            if (seg.type === "mention") {
              let npubPath = seg.bech32;
              try {
                npubPath = nip19.npubEncode(seg.pubkey);
              } catch {
                // fallback
              }
              return (
                <Link
                  key={i}
                  to={`/${npubPath}`}
                  className="text-violet-300 hover:underline font-medium"
                >
                  @<UserName pubKey={seg.pubkey} realClassName="text-violet-300 font-medium" />
                </Link>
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
              return <CustomEmoji key={i} shortcode={seg.shortcode} url={seg.url} size={15} />;
            }
            if (seg.type === "event-ref") {
              if (/^(?:note1|nevent1)/i.test(seg.bech32)) {
                return (
                  <Link
                    key={i}
                    to={`/${seg.bech32}`}
                    className="text-violet-300 hover:underline"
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
                  className="text-violet-300 hover:underline"
                >
                  {seg.label}
                </a>
              );
            }
            return (
              <a
                key={i}
                href={seg.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-violet-300 hover:underline"
              >
                {seg.label}
              </a>
            );
          })}
        </div>
      )}
      {replyMedia.length > 0 && (
        <div
          className={`grid gap-1.5 pl-6 ${replyMedia.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}
        >
          {replyMedia.map((item, idx) =>
            item.kind === "image" ? (
              onOpenMedia ? (
                <button
                  key={item.url}
                  type="button"
                  data-testid="reply-media-image"
                  aria-label="Open image"
                  onClick={() => onOpenMedia(replyMedia, idx)}
                  style={{
                    aspectRatio: resolveStableMediaAspectRatio({
                      width: item.width,
                      height: item.height,
                      isGrid: replyMedia.length > 1,
                    }),
                  }}
                  className="block w-full max-h-36 overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50 cursor-zoom-in p-0 text-left"
                >
                  <ProxyImg
                    src={item.url}
                    width={240}
                    square={false}
                    blurhash={item.blurhash}
                    mediaWidth={item.width}
                    mediaHeight={item.height}
                    alt={item.alt ?? ""}
                    className="w-full h-full object-cover block"
                  />
                </button>
              ) : (
                <a
                  key={item.url}
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    aspectRatio: resolveStableMediaAspectRatio({
                      width: item.width,
                      height: item.height,
                      isGrid: replyMedia.length > 1,
                    }),
                  }}
                  className="block w-full max-h-36 overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50"
                >
                  <ProxyImg
                    src={item.url}
                    width={240}
                    square={false}
                    blurhash={item.blurhash}
                    mediaWidth={item.width}
                    mediaHeight={item.height}
                    alt={item.alt ?? ""}
                    className="w-full h-full object-cover block"
                  />
                </a>
              )
            ) : (
              <div key={item.url} className="relative aspect-video max-h-36 w-full overflow-hidden rounded-lg bg-black/50 border border-slate-700/50">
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
                {onOpenMedia && (
                  <button
                    type="button"
                    data-testid="reply-media-video-expand"
                    aria-label="Open video in media viewer"
                    title="Open in media viewer"
                    onClick={(e) => {
                      const vid = e.currentTarget.parentElement?.querySelector("video");
                      vid?.pause();
                      onOpenMedia(replyMedia, idx);
                    }}
                    className="absolute top-1.5 right-1.5 inline-flex items-center justify-center w-6 h-6 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors cursor-pointer"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                      <path d="M13.28 7.78l3.22-3.22v2.69a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.69l-3.22 3.22a.75.75 0 001.06 1.06zM2 17.25v-4.5a.75.75 0 011.5 0v2.69l3.22-3.22a.75.75 0 011.06 1.06L4.56 16.5h2.69a.75.75 0 010 1.5h-4.5a.747.747 0 01-.75-.75z" />
                    </svg>
                  </button>
                )}
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
});

interface PostContextBadge {
  kind: "repost" | "like";
  reaction?: ReactionDisplay;
  actorPubKey?: string;
  isViewerActor?: boolean;
  createdAt: number;
}

interface UserPostItemProps {
  event: NostrEvent;
  author?: PostAuthorMeta;
  highlighted?: boolean;
  contextBadge?: PostContextBadge;
  engagement?: NoteEngagementSummary;
  repliesOpen?: boolean;
  repliesLoading?: boolean;
  canWrite?: boolean;
  viewerPubKey?: string | null;
  resolveReplyAuthor?: (pubKey: string) => PostAuthorMeta | undefined;
  onToggleReplies: (event: NostrEvent) => void;
  onLike: (event: NostrEvent, content?: string, emojiTag?: string[]) => void;
  onRepost: (event: NostrEvent) => void;
  onZap: (event: NostrEvent, author?: PostAuthorMeta) => void;
  onSubmitReply: (event: NostrEvent, content: string) => Promise<void>;
  onOpenMedia?: (items: MediaModalItem[], index: number) => void;
  onOpenThread?: (event: NostrEvent) => void;
  onRequireSignIn?: () => void;
}

const UserPostItem: React.FC<UserPostItemProps> = React.memo(
  ({
    event,
    author,
    highlighted = false,
    contextBadge,
    engagement = EMPTY_NOTE_ENGAGEMENT,
    repliesOpen = false,
    repliesLoading = false,
    canWrite = false,
    viewerPubKey = null,
    resolveReplyAuthor,
    onToggleReplies,
    onLike,
    onRepost,
    onZap,
    onSubmitReply,
    onOpenMedia,
    onOpenThread,
    onRequireSignIn,
  }) => {
    const [expanded, setExpanded] = useState(highlighted);
    const [replyDraft, setReplyDraft] = useState("");
    const [replySubmitting, setReplySubmitting] = useState(false);
    const [showAllReplies, setShowAllReplies] = useState(false);
    useEffect(() => {
      if (highlighted) setExpanded(true);
    }, [highlighted]);

    const sortedReplies = useMemo(() => {
      if (!repliesOpen || engagement.replyEvents.length <= 1) return engagement.replyEvents;
      return [...engagement.replyEvents].sort((a, b) => {
        const aPk = a.pubkey.toLowerCase();
        const bPk = b.pubkey.toLowerCase();
        const aRank =
          viewerPubKey && aPk === viewerPubKey
            ? -1
            : (resolveReplyAuthor?.(aPk)?.distance ?? 1000);
        const bRank =
          viewerPubKey && bPk === viewerPubKey
            ? -1
            : (resolveReplyAuthor?.(bPk)?.distance ?? 1000);
        if (aRank !== bRank) return aRank - bRank;
        return b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id);
      });
    }, [repliesOpen, engagement.replyEvents, viewerPubKey, resolveReplyAuthor]);

    const handleToggleReplies = useCallback(() => onToggleReplies(event), [onToggleReplies, event]);
    const handleLike = useCallback(
      (content?: string, emojiTag?: string[]) => onLike(event, content, emojiTag),
      [onLike, event]
    );
    const handleRepost = useCallback(() => onRepost(event), [onRepost, event]);
    const handleZap = useCallback(() => onZap(event, author), [onZap, event, author]);
    const threadPath = useMemo(
      () => encodeThreadRoutePath(event),
      [event.id, event.pubkey, event.kind]
    );

    const handleArticleClick = useCallback(
      (e: React.MouseEvent<HTMLElement>) => {
        if (!onOpenThread) return;
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
        e.preventDefault();
        onOpenThread(event);
      },
      [onOpenThread, event]
    );

    const handleArticleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLElement>) => {
        if (!onOpenThread) return;
        if (e.key !== "Enter" && e.key !== " ") return;
        if (shouldIgnorePostCardClick(e.target)) return;
        e.preventDefault();
        onOpenThread(event);
      },
      [onOpenThread, event]
    );

    const handleReplyFormSubmit = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = replyDraft.trim();
        if (!trimmed || replySubmitting) return;
        setReplyDraft("");
        setReplySubmitting(true);
        void onSubmitReply(event, trimmed).finally(() => setReplySubmitting(false));
      },
      [replyDraft, replySubmitting, onSubmitReply, event]
    );

    const parsed = useMemo(() => parseNoteContent(event.content, event.tags), [event.content, event.tags]);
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
        role={onOpenThread ? "link" : undefined}
        tabIndex={onOpenThread ? 0 : undefined}
        aria-label={onOpenThread ? "Open thread" : undefined}
        onClick={onOpenThread ? handleArticleClick : undefined}
        onKeyDown={onOpenThread ? handleArticleKeyDown : undefined}
        className={`rounded-xl glass-card p-3 flex flex-col gap-2 text-xs transition-colors duration-150 [contain:layout_style] ${
          onOpenThread
            ? "cursor-pointer hover:border-slate-500/70 hover:bg-slate-800/45 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
            : ""
        } ${highlighted ? "ring-2 ring-violet-400/80 bg-violet-500/15" : ""}`}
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
                <span className="truncate">
                  {contextBadge.isViewerActor ? (
                    "You reposted"
                  ) : contextBadge.actorPubKey ? (
                    <>
                      <UserName
                        pubKey={contextBadge.actorPubKey}
                        realClassName="font-medium text-slate-300"
                        placeholderClassName="italic text-slate-400"
                      />{" "}
                      reposted
                    </>
                  ) : (
                    "Reposted"
                  )}
                </span>
              </>
            ) : (
              <span data-testid="post-reaction-badge" className="inline-flex items-center gap-1.5 min-w-0">
                <ReactionGlyph
                  reaction={contextBadge.reaction ?? { kind: "default-like" }}
                  size={14}
                />
                <span className="truncate">
                  {contextBadge.isViewerActor ? (
                    (contextBadge.reaction?.kind ?? "default-like") === "default-like"
                      ? "You liked"
                      : "You reacted"
                  ) : contextBadge.actorPubKey ? (
                    <>
                      <UserName
                        pubKey={contextBadge.actorPubKey}
                        realClassName="font-medium text-slate-300"
                        placeholderClassName="italic text-slate-400"
                      />{" "}
                      {(contextBadge.reaction?.kind ?? "default-like") === "default-like"
                        ? "liked"
                        : "reacted"}
                    </>
                  ) : (contextBadge.reaction?.kind ?? "default-like") === "default-like" ? (
                    "Liked"
                  ) : (
                    "Reacted"
                  )}
                </span>
              </span>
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
            <Link
              to={threadPath}
              onClick={() => primeKnownEvent(event)}
              className="hover:text-slate-200 transition-colors"
              title={new Date(event.created_at * 1000).toLocaleString()}
            >
              {timeLabel}
            </Link>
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
                  if (/^(?:note1|nevent1)/i.test(seg.bech32)) {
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
            {media.map((item, idx) =>
              item.kind === "image" ? (
                onOpenMedia ? (
                  <button
                    key={item.url}
                    type="button"
                    data-testid="post-media-image"
                    aria-label="Open image"
                    onClick={() => onOpenMedia(media, idx)}
                    style={{
                      aspectRatio: resolveStableMediaAspectRatio({
                        width: item.width,
                        height: item.height,
                        isGrid: media.length > 1,
                      }),
                    }}
                    className="block w-full max-h-52 overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50 cursor-zoom-in p-0 text-left hover:border-slate-500/70 transition-colors"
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
                  <a
                    key={item.url}
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      aspectRatio: resolveStableMediaAspectRatio({
                        width: item.width,
                        height: item.height,
                        isGrid: media.length > 1,
                      }),
                    }}
                    className="block w-full max-h-52 overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50"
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
                  </a>
                )
              ) : (
                <div key={item.url} className="relative aspect-video max-h-52 w-full overflow-hidden rounded-lg bg-black/50 border border-slate-700/50">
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
                  {onOpenMedia && (
                    <button
                      type="button"
                      data-testid="post-media-video-expand"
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
                  )}
                </div>
              )
            )}
          </div>
        )}

        <NoteEngagementBar
          engagement={engagement}
          irisUrl={irisUrl}
          repliesOpen={repliesOpen}
          onToggleReplies={handleToggleReplies}
          onRepost={handleRepost}
          onLike={handleLike}
          onZap={handleZap}
        />

        {repliesOpen && (
          <div
            data-testid="post-replies-panel"
            className="flex flex-col gap-1.5 pt-1.5 pl-2 border-l border-slate-700/60"
          >
            {canWrite ? (
              <form onSubmit={handleReplyFormSubmit} className="flex items-center gap-1.5">
                <input
                  type="text"
                  data-testid="post-reply-input"
                  aria-label="Write a reply"
                  placeholder="Write a reply…"
                  value={replyDraft}
                  onChange={(e) => setReplyDraft(e.target.value)}
                  maxLength={500}
                  className="min-w-0 flex-1 rounded-full bg-slate-900/70 border border-slate-700/65 px-2.5 py-1 text-[11.5px] text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-violet-400/70"
                />
                <button
                  type="submit"
                  data-testid="post-reply-send"
                  disabled={!replyDraft.trim() || replySubmitting}
                  aria-label="Send reply"
                  className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
                >
                  <svg viewBox="0 0 20 20" fill="currentColor" className="w-3 h-3" aria-hidden="true">
                    <path d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z" />
                  </svg>
                </button>
              </form>
            ) : onRequireSignIn ? (
              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 pb-0.5">
                <span>
                  {engagement.replyEvents.length > 0
                    ? `${engagement.replyEvents.length} ${
                        engagement.replyEvents.length === 1 ? "reply" : "replies"
                      }`
                    : "Replies"}
                </span>
                <button
                  type="button"
                  onClick={onRequireSignIn}
                  className="text-violet-300 hover:text-violet-200 font-medium cursor-pointer"
                >
                  Sign in to reply
                </button>
              </div>
            ) : null}

            {sortedReplies.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-0.5">
                {repliesLoading ? "Loading replies…" : "No replies yet."}
              </div>
            ) : (
              <div className="flex flex-col">
                {(showAllReplies
                  ? sortedReplies
                  : sortedReplies.slice(0, INITIAL_VISIBLE_REPLIES)
                ).map((reply) => (
                  <ReplyMiniItem
                    key={reply.id}
                    event={reply}
                    author={resolveReplyAuthor?.(reply.pubkey.toLowerCase())}
                    onOpenMedia={onOpenMedia}
                    onOpenThread={onOpenThread}
                  />
                ))}
                {!showAllReplies && sortedReplies.length > INITIAL_VISIBLE_REPLIES && (
                  <button
                    type="button"
                    onClick={() => setShowAllReplies(true)}
                    className="self-start pt-1 text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
                  >
                    Show all {sortedReplies.length} replies
                  </button>
                )}
              </div>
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

/**
 * Measured-height offscreen page container (mirrors iris-social's ProfileFeedPage).
 * Keeps long scrolled profile feeds lightweight by unmounting offscreen 16-card pages
 * while preserving their exact measured height so scrolling back never jumps.
 */
const FeedPageChunk: React.FC<{
  complete: boolean;
  itemKeysSignature: string;
  children: React.ReactNode;
}> = React.memo(({ complete, itemKeysSignature, children }) => {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const [parkedHeight, setParkedHeight] = useState<number | null>(null);
  const parkedRef = useRef(false);
  const measuredWidthRef = useRef(0);
  const measuredSigRef = useRef(itemKeysSignature);
  const completeRef = useRef(complete);
  completeRef.current = complete;

  // If items inside a parked page changed or page is no longer complete, unpark to remeasure cleanly
  useEffect(() => {
    if (
      parkedRef.current &&
      (!complete || itemKeysSignature !== measuredSigRef.current)
    ) {
      parkedRef.current = false;
      setParkedHeight(null);
    }
  }, [complete, itemKeysSignature]);

  useEffect(() => {
    const el = pageRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const scrollRoot = el.closest(".overflow-y-auto");

    const hasActiveInnerState = () => {
      if (el.contains(document.activeElement)) return true;
      if (el.querySelector('[aria-expanded="true"], [data-focused="true"]')) return true;
      const mediaEls = el.querySelectorAll<HTMLMediaElement>("audio, video");
      for (let i = 0; i < mediaEls.length; i++) {
        if (!mediaEls[i].paused || mediaEls[i].currentTime > 0) return true;
      }
      return false;
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || !entry.boundingClientRect.width) return;
        if (entry.isIntersecting) {
          if (parkedRef.current) {
            parkedRef.current = false;
            setParkedHeight(null);
          }
        } else if (
          completeRef.current &&
          !parkedRef.current &&
          entry.boundingClientRect.height > 0 &&
          !hasActiveInnerState()
        ) {
          measuredWidthRef.current = entry.boundingClientRect.width;
          measuredSigRef.current = itemKeysSignature;
          parkedRef.current = true;
          setParkedHeight(entry.boundingClientRect.height);
        }
      },
      { root: scrollRoot instanceof Element ? scrollRoot : null, rootMargin: "1200px 0px" }
    );
    observer.observe(el);

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const w = entries[0]?.contentRect.width ?? 0;
            if (parkedRef.current && w > 0 && Math.abs(w - measuredWidthRef.current) > 1) {
              parkedRef.current = false;
              setParkedHeight(null);
            }
          })
        : null;
    ro?.observe(el);

    return () => {
      observer.disconnect();
      ro?.disconnect();
    };
  }, [itemKeysSignature]);

  return (
    <div
      ref={pageRef}
      data-feed-page-chunk="true"
      data-parked={parkedHeight !== null ? "true" : "false"}
      className="flex min-w-0 flex-col gap-2"
      style={parkedHeight !== null ? { height: `${parkedHeight}px` } : undefined}
    >
      {parkedHeight === null ? children : null}
    </div>
  );
});

interface UserPostsFeedProps {
  pubKey: string;
  author?: PostAuthorMeta;
  focusedPost?: FocusedPostRequest | null;
  viewerPubKey?: string | null;
  signedInPubKey?: string | null;
  canWrite?: boolean;
  onLikePost?: (
    target: NostrEvent,
    content?: string,
    emojiTag?: string[]
  ) => Promise<NostrEvent | null>;
  onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
  onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
  onOpenMedia?: (items: MediaModalItem[], index: number) => void;
  onOpenZap?: (target: ZapModalTarget) => void;
  onOpenThread?: (event: NostrEvent) => void;
  lastPaidZap?: { noteId: string; amountSats: number; seq: number } | null;
  onRequireSignIn?: () => void;
}

export const UserPostsFeed: React.FC<UserPostsFeedProps> = ({
  pubKey,
  author,
  focusedPost = null,
  viewerPubKey = null,
  signedInPubKey = null,
  canWrite = false,
  onLikePost,
  onRepostPost,
  onReplyPost,
  onOpenMedia,
  onOpenZap,
  onOpenThread,
  lastPaidZap = null,
  onRequireSignIn,
}) => {
  const normalizedPubKey = pubKey.toLowerCase();
  const normalizedViewer = signedInPubKey?.toLowerCase() ?? null;
  const youPubKey = (viewerPubKey ?? signedInPubKey)?.toLowerCase() ?? null;
  const showYouTab = Boolean(youPubKey && youPubKey !== normalizedPubKey);
  const visibleTabs = useMemo<readonly { id: ProfileFeedTab; label: string }[]>(
    () => (showYouTab ? [...BASE_PROFILE_FEED_TABS, { id: "you", label: "You" }] : BASE_PROFILE_FEED_TABS),
    [showYouTab]
  );
  const [activeTab, setActiveTab] = useState<ProfileFeedTab>("posts");
  const [buckets, setBuckets] = useState<ProfileBuckets>(() =>
    getOrCreateProfileBuckets(normalizedPubKey)
  );
  const [loadingStreams, setLoadingStreams] = useState<Record<FeedStreamKey, boolean>>({
    notes: false,
    reposts: false,
    likes: false,
    you: false,
  });
  const [resolvingTargets, setResolvingTargets] = useState(false);
  const [targetVersion, setTargetVersion] = useState(0);
  const [engagementVersion, setEngagementVersion] = useState(0);
  useEffect(() => {
    const onUpdate = () => setEngagementVersion((v) => v + 1);
    engagementListeners.add(onUpdate);
    return () => {
      engagementListeners.delete(onUpdate);
    };
  }, []);
  const appSettings = useAppSettings();
  const [graphReady, setGraphReady] = useState(() => graphClient.getStatus().ready);
  const [graphRoot, setGraphRoot] = useState(() => graphClient.getStatus().root);
  const [graphTier, setGraphTier] = useState(() => graphClient.getStatus().datasetTier);
  useEffect(() => {
    const cur = graphClient.getStatus();
    setGraphReady(cur.ready);
    setGraphRoot(cur.root);
    setGraphTier(cur.datasetTier);
    return graphClient.subscribe((status) => {
      setGraphReady((prev) => (prev === status.ready ? prev : status.ready));
      setGraphRoot((prev) => (prev === status.root ? prev : status.root));
      setGraphTier((prev) => (prev === status.datasetTier ? prev : status.datasetTier));
    });
  }, []);
  const engagementScopeKey = `${graphReady ? 1 : 0}:${graphRoot.toLowerCase()}:${graphTier}:${appSettings.showOvermuted ? 1 : 0}`;
  const engagementScopeRef = useRef(engagementScopeKey);
  engagementScopeRef.current = engagementScopeKey;

  useEffect(() => {
    if (engagementScopeKey === activeEngagementScopeKey) return;
    resetEngagementCachesForScope(engagementScopeKey);
    for (const req of engagementFetchesRef.current) req.cancel();
    engagementFetchesRef.current = [];
    setLoadingReplyIds(new Set());
    setEngagementVersion((v) => v + 1);
  }, [engagementScopeKey]);
  const [openReplyIds, setOpenReplyIds] = useState<Set<string>>(() => new Set());
  const openReplyIdsRef = useRef<Set<string>>(new Set());
  const [loadingReplyIds, setLoadingReplyIds] = useState<Set<string>>(() => new Set());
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
  const engagementFetchesRef = useRef<Array<{ cancel: () => void }>>([]);
  const inFlightStreamsRef = useRef<Record<FeedStreamKey, boolean>>({
    notes: false,
    reposts: false,
    likes: false,
    you: false,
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
  const initialCoalesceTimersRef = useRef<Partial<Record<FeedStreamKey, ReturnType<typeof setTimeout>>>>({});
  const initialPendingBatchesRef = useRef<Partial<Record<FeedStreamKey, NostrEvent[]>>>({});
  const fullPageStartsRef = useRef<Set<string>>(new Set());

  const getScrollContainer = useCallback((): HTMLElement | null => {
    const el = sectionRef.current;
    if (!el) return null;
    return (el.closest(".overflow-y-auto") as HTMLElement | null) ?? null;
  }, []);

  const isFeedViewportFrozen = useCallback(
    (stream: FeedStreamKey): boolean => {
      const store = getOrCreateProfileBuckets(normalizedPubKey);
      if (store[stream].events.length === 0) return false;
      const scroller = getScrollContainer();
      if (!scroller) return store[stream].loaded;
      // Once the user has scrolled down into the feed OR the feed has painted cards above/at viewport,
      // never splice newly arriving items above what they are reading.
      const sectionTop = sectionRef.current?.offsetTop ?? 0;
      return scroller.scrollTop > Math.max(20, sectionTop - 24) || store[stream].loaded;
    },
    [normalizedPubKey, getScrollContainer]
  );

  useHorizontalWheelScroll(tabsScrollRef, true);

  // Sync bucket state when switching profiles
  useEffect(() => {
    profileGenRef.current++;
    for (const key of ["notes", "reposts", "likes", "you"] as const) {
      activeFetchesRef.current[key]?.cancel();
      activeFetchesRef.current[key] = undefined;
      inFlightStreamsRef.current[key] = false;
      const coalesceTimer = initialCoalesceTimersRef.current[key];
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        initialCoalesceTimersRef.current[key] = undefined;
      }
      initialPendingBatchesRef.current[key] = undefined;
    }
    fullPageStartsRef.current = new Set();
    targetFetchRef.current?.cancel();
    targetFetchRef.current = null;
    for (const req of engagementFetchesRef.current) req.cancel();
    engagementFetchesRef.current = [];
    requestedTargetIdsRef.current.clear();
    emptyFilterStreakRef.current = 0;
    setAutoFetchPaused(false);
    setResolvingTargets(false);
    setPinnedForeignEvent(null);
    openReplyIdsRef.current = new Set();
    setOpenReplyIds(new Set());
    setLoadingReplyIds(new Set());
    setLoadingStreams({ notes: false, reposts: false, likes: false, you: false });

    const cached = getOrCreateProfileBuckets(normalizedPubKey);
    if (cached.youViewerPubKey !== youPubKey) {
      cached.you = createEmptyBucket();
      cached.youViewerPubKey = youPubKey;
    }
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
      you: { ...cached.you },
      youViewerPubKey: cached.youViewerPubKey,
    });

    return () => {
      profileGenRef.current++;
      for (const key of ["notes", "reposts", "likes", "you"] as const) {
        activeFetchesRef.current[key]?.cancel();
        activeFetchesRef.current[key] = undefined;
        inFlightStreamsRef.current[key] = false;
        const coalesceTimer = initialCoalesceTimersRef.current[key];
        if (coalesceTimer) {
          clearTimeout(coalesceTimer);
          initialCoalesceTimersRef.current[key] = undefined;
        }
        initialPendingBatchesRef.current[key] = undefined;
      }
      targetFetchRef.current?.cancel();
      targetFetchRef.current = null;
      for (const req of engagementFetchesRef.current) req.cancel();
      engagementFetchesRef.current = [];
    };
  }, [normalizedPubKey]);

  // When active viewer changes on the same profile (e.g. sign-in), only reset the "You" bucket
  // without yanking the user out of their current tab or closing popovers.
  useEffect(() => {
    const cached = getOrCreateProfileBuckets(normalizedPubKey);
    if (cached.youViewerPubKey === youPubKey) return;
    activeFetchesRef.current.you?.cancel();
    activeFetchesRef.current.you = undefined;
    inFlightStreamsRef.current.you = false;
    cached.you = createEmptyBucket();
    cached.youViewerPubKey = youPubKey;
    setLoadingStreams((prev) => (prev.you ? { ...prev, you: false } : prev));
    setBuckets((prev) => ({
      ...prev,
      you: { ...cached.you },
      youViewerPubKey: youPubKey,
    }));
    if (activeTabRef.current === "you" && (!youPubKey || youPubKey === normalizedPubKey)) {
      setActiveTab("posts");
    }
  }, [normalizedPubKey, youPubKey]);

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

      const applyIncomingBatch = (batch: NostrEvent[], forceImmediate: boolean) => {
        if (myGen !== profileGenRef.current || batch.length === 0) return;

        // Coalesce multi-relay trickle during initial cold paint so cards don't jump 4x in the first 200ms
        if (initial && store[stream].events.length === 0 && !forceImmediate) {
          const pending = initialPendingBatchesRef.current[stream] ?? [];
          pending.push(...batch);
          initialPendingBatchesRef.current[stream] = pending;
          if (pending.length >= 6) {
            const t = initialCoalesceTimersRef.current[stream];
            if (t) {
              clearTimeout(t);
              initialCoalesceTimersRef.current[stream] = undefined;
            }
            initialPendingBatchesRef.current[stream] = undefined;
            applyIncomingBatch(pending, true);
            return;
          }
          if (!initialCoalesceTimersRef.current[stream]) {
            initialCoalesceTimersRef.current[stream] = setTimeout(() => {
              initialCoalesceTimersRef.current[stream] = undefined;
              const buffered = initialPendingBatchesRef.current[stream];
              initialPendingBatchesRef.current[stream] = undefined;
              if (buffered && buffered.length > 0) {
                applyIncomingBatch(buffered, true);
              }
            }, INITIAL_FEED_COALESCE_MS);
          }
          return;
        }

        const merged = mergeFeedEventsWithoutViewportShift({
          existing: store[stream].events,
          existingDeferred: store[stream].deferredNewer,
          incoming: batch,
          mode: initial ? "initial" : "older",
          viewportFrozen: initial ? isFeedViewportFrozen(stream) || store[stream].events.length > 0 : true,
        });
        if (!merged.changed) return;
        store[stream].events = merged.events;
        store[stream].deferredNewer = merged.deferredNewer;
        setBuckets((prev) => ({
          ...prev,
          [stream]: { ...store[stream] },
        }));
      };

      const req =
        stream === "you"
          ? youPubKey && youPubKey !== normalizedPubKey
            ? fetchProfileInteractionsPage(normalizedPubKey, youPubKey, {
                until,
                limit,
                timeoutMs: 3_500,
                onUpdate: (batch) => applyIncomingBatch(batch, false),
              })
            : { promise: Promise.resolve<NostrEvent[]>([]), cancel: () => {} }
          : fetchUserPostsPage(normalizedPubKey, {
              kinds: streamKinds(stream),
              until,
              limit,
              timeoutMs: 3_500,
              onUpdate: (batch) => applyIncomingBatch(batch, false),
            });
      activeFetchesRef.current[stream] = req;

      void req.promise.then((pageEvents) => {
        if (myGen !== profileGenRef.current) return;
        const t = initialCoalesceTimersRef.current[stream];
        if (t) {
          clearTimeout(t);
          initialCoalesceTimersRef.current[stream] = undefined;
        }
        const buffered = initialPendingBatchesRef.current[stream] ?? [];
        initialPendingBatchesRef.current[stream] = undefined;
        const combined = buffered.length > 0 ? [...buffered, ...pageEvents] : pageEvents;

        let newCount = 0;
        let oldest = store[stream].oldestTs;
        for (const ev of combined) {
          const eid = ev.id.toLowerCase();
          if (!beforeIds.has(eid)) {
            beforeIds.add(eid);
            newCount++;
          }
          if (oldest === null || ev.created_at < oldest) {
            oldest = ev.created_at;
          }
        }
        const merged = mergeFeedEventsWithoutViewportShift({
          existing: store[stream].events,
          existingDeferred: store[stream].deferredNewer,
          incoming: combined,
          mode: initial ? "initial" : "older",
          viewportFrozen: initial ? isFeedViewportFrozen(stream) || store[stream].events.length > 0 : true,
        });
        store[stream].events = merged.events;
        store[stream].deferredNewer = merged.deferredNewer;
        store[stream].oldestTs = oldest;
        store[stream].loaded = true;
        store[stream].hasMore = newCount > 0 && combined.length >= Math.min(3, limit);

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
    [normalizedPubKey, youPubKey, countTabMatches, isFeedViewportFrozen]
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

  // Prepend optimistic local notes posted by this user immediately when at top, or defer if scrolled
  useEffect(() => {
    return subscribeLocalPostedNotes((event) => {
      if (event.kind !== 1 || event.pubkey.toLowerCase() !== normalizedPubKey) return;
      const store = getOrCreateProfileBuckets(normalizedPubKey);
      const scroller = getScrollContainer();
      const atTop = !scroller || scroller.scrollTop <= 24;
      if (atTop) {
        store.notes.events = mergeSortedEvents(store.notes.events, [event]);
      } else {
        const merged = mergeFeedEventsWithoutViewportShift({
          existing: store.notes.events,
          existingDeferred: store.notes.deferredNewer,
          incoming: [event],
          mode: "live",
          viewportFrozen: true,
        });
        store.notes.events = merged.events;
        store.notes.deferredNewer = merged.deferredNewer;
      }
      setBuckets((prev) => ({
        ...prev,
        notes: { ...store.notes },
      }));
    });
  }, [normalizedPubKey, getScrollContainer]);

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

  // Resolve target events for Reposts, Likes, and You (kind 6/7/16) in one batched REQ
  useEffect(() => {
    if (activeTab !== "reposts" && activeTab !== "likes" && activeTab !== "you") {
      setResolvingTargets(false);
      return;
    }
    const sourceEvents =
      activeTab === "reposts"
        ? buckets.reposts.events
        : activeTab === "likes"
          ? buckets.likes.events
          : buckets.you.events;
    const missingIds: string[] = [];
    let embeddedAdded = false;

    for (const ev of sourceEvents) {
      if (ev.kind === 7) {
        if (ev.content.trim() === "-") continue;
      } else if (ev.kind === 6 || ev.kind === 16) {
        const embedded = extractEmbeddedRepostEvent(ev);
        if (embedded) {
          if (!targetEventCache.has(embedded.id)) {
            cacheTargetEvent(embedded);
            embeddedAdded = true;
          }
          continue;
        }
      } else if (activeTab === "you") {
        // Notes/replies/articles in "You" render directly without target lookup
        continue;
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
  }, [activeTab, buckets.reposts.events, buckets.likes.events, buckets.you.events]);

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

    if (activeTab === "likes") {
      for (const likeEv of buckets.likes.events) {
        const content = likeEv.content.trim();
        if (content === "-") continue;
        const refId = extractReferencedEventId(likeEv.tags);
        if (!refId || seen.has(refId)) continue;
        const target = targetEventCache.get(refId);
        if (!target) continue;
        seen.add(refId);
        items.push({
          key: `like:${likeEv.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "like",
            reaction: extractReactionDisplay(likeEv.content, likeEv.tags),
            createdAt: likeEv.created_at,
          },
        });
      }
      return items;
    }

    // "you" tab: bidirectional interactions between profile and viewer
    const seenReactionKeys = new Set<string>();
    for (const ev of buckets.you.events) {
      const actorPk = ev.pubkey.toLowerCase();
      const isViewerActor = Boolean(youPubKey && actorPk === youPubKey);
      if (ev.kind === 6 || ev.kind === 16) {
        const embedded = extractEmbeddedRepostEvent(ev);
        const refId = embedded?.id ?? extractReferencedEventId(ev.tags);
        if (!refId) continue;
        const target = targetEventCache.get(refId) ?? embedded;
        if (!target) continue;
        const dedupKey = `repost:${actorPk}:${refId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        items.push({
          key: `you-repost:${ev.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "repost",
            actorPubKey: actorPk,
            isViewerActor,
            createdAt: ev.created_at,
          },
        });
        continue;
      }
      if (ev.kind === 7) {
        const content = ev.content.trim();
        if (content === "-") continue;
        const refId = extractReferencedEventId(ev.tags);
        if (!refId) continue;
        const rKey = `${actorPk}:${refId}`;
        if (seenReactionKeys.has(rKey)) continue;
        const target = targetEventCache.get(refId);
        if (!target) continue;
        seenReactionKeys.add(rKey);
        items.push({
          key: `you-like:${ev.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "like",
            reaction: extractReactionDisplay(ev.content, ev.tags),
            actorPubKey: actorPk,
            isViewerActor,
            createdAt: ev.created_at,
          },
        });
        continue;
      }
      const id = ev.id.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({ key: `you:${id}`, event: ev });
    }
    return items;
  }, [activeTab, buckets, targetVersion, pinnedForeignEvent, focusedPost, youPubKey]);

  // Batch-fetch social-graph-filtered engagement stats (replies, reposts, reactions, zaps) for visible posts
  useEffect(() => {
    if (!graphReady) return;
    resetEngagementCachesForScope(engagementScopeKey);
    const unqueried: string[] = [];
    for (const item of visibleItems) {
      const id = item.event.id.toLowerCase();
      if (!queriedEngagementIds.has(id)) {
        rememberBoundedId(queriedEngagementIds, id, MAX_QUERIED_ENGAGEMENTS);
        unqueried.push(id);
      }
    }
    if (unqueried.length === 0) return;

    const myGen = profileGenRef.current;
    const myScope = engagementScopeKey;
    for (let i = 0; i < unqueried.length; i += ENGAGEMENT_BATCH_SIZE) {
      const chunk = unqueried.slice(i, i + ENGAGEMENT_BATCH_SIZE);
      const applyBatch = (rawEvents: NostrEvent[]) => {
        void summarizeSocialGraphEngagements(chunk, rawEvents, normalizedViewer).then(
          (summaries) => {
            if (myGen !== profileGenRef.current || myScope !== engagementScopeRef.current) return;
            for (const [noteId, summary] of summaries) {
              upsertCachedEngagement(noteId, summary);
            }
            setEngagementVersion((v) => v + 1);
          },
          () => {}
        );
      };
      const req = fetchNoteEngagementEvents(chunk, {
        timeoutMs: 3_500,
        onUpdate: applyBatch,
      });
      engagementFetchesRef.current.push(req);
      void req.promise.then((rawEvents) => {
        applyBatch(rawEvents);
        engagementFetchesRef.current = engagementFetchesRef.current.filter((r) => r !== req);
      });
    }
  }, [visibleItems, normalizedViewer, engagementScopeKey, graphReady]);

  // Resolve social-graph distance & profile metadata for non-owner post & open-reply authors
  useEffect(() => {
    void engagementVersion;
    const missingAuthors: string[] = [];
    const syncHits: Record<string, PostAuthorMeta> = {};
    const collectAuthor = (rawPk: string) => {
      const pk = rawPk.toLowerCase();
      if (pk === normalizedPubKey) return;
      if (resolvedAuthorKeysRef.current.has(pk) || requestedAuthorPksRef.current.has(pk)) return;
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
    };

    for (const item of visibleItems) {
      collectAuthor(item.event.pubkey);
      const noteId = item.event.id.toLowerCase();
      if (openReplyIds.has(noteId)) {
        const eng = engagementCache.get(noteId);
        if (eng) {
          for (const reply of eng.replyEvents) {
            collectAuthor(reply.pubkey);
          }
        }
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
  }, [visibleItems, normalizedPubKey, openReplyIds, engagementVersion]);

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

  const handleToggleReplies = useCallback((targetEvent: NostrEvent) => {
    const noteId = targetEvent.id.toLowerCase();
    const opening = !openReplyIdsRef.current.has(noteId);
    const nextOpen = new Set(openReplyIdsRef.current);
    if (opening) nextOpen.add(noteId);
    else nextOpen.delete(noteId);
    openReplyIdsRef.current = nextOpen;
    setOpenReplyIds(nextOpen);
  }, []);

  // Fetch social-graph-filtered thread replies whenever a reply drawer is open & unqueried
  useEffect(() => {
    if (!graphReady || openReplyIds.size === 0) return;
    resetEngagementCachesForScope(engagementScopeKey);
    const myGen = profileGenRef.current;
    const myScope = engagementScopeKey;
    for (const noteId of openReplyIds) {
      if (queriedThreadReplyIds.has(noteId)) continue;
      rememberBoundedId(queriedThreadReplyIds, noteId, MAX_QUERIED_ENGAGEMENTS);
      setLoadingReplyIds((prev) => new Set(prev).add(noteId));
      const applyReplies = (rawEvents: NostrEvent[]) => {
        return summarizeSocialGraphEngagements([noteId], rawEvents, normalizedViewer).then(
          (summaries) => {
            if (myGen !== profileGenRef.current || myScope !== engagementScopeRef.current) return;
            const summary = summaries.get(noteId);
            if (summary) {
              upsertCachedEngagement(noteId, summary);
              setEngagementVersion((v) => v + 1);
            }
          },
          () => {}
        );
      };
      const req = fetchNoteEngagementEvents([noteId], {
        kinds: [1, 1111],
        limit: 100,
        timeoutMs: 3_000,
        onUpdate: (rawEvents) => {
          void applyReplies(rawEvents);
        },
      });
      engagementFetchesRef.current.push(req);
      void req.promise.then(async (rawEvents) => {
        await applyReplies(rawEvents);
        engagementFetchesRef.current = engagementFetchesRef.current.filter((r) => r !== req);
        if (myGen === profileGenRef.current && myScope === engagementScopeRef.current) {
          setLoadingReplyIds((prev) => {
            const next = new Set(prev);
            next.delete(noteId);
            return next;
          });
        }
      });
    }
  }, [openReplyIds, normalizedViewer, engagementScopeKey, graphReady]);

  const handleLikeAction = useCallback(
    (targetEvent: NostrEvent, content = "+", emojiTag?: string[]) => {
      if (!canWrite || !onLikePost || !normalizedViewer) {
        onRequireSignIn?.();
        return;
      }
      const normalizedContent = content.trim() || "+";
      const noteId = targetEvent.id.toLowerCase();
      const current = resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
      const currentContent = current.viewerReacted ? current.viewerReactionContent ?? "+" : null;
      if (currentContent === normalizedContent) return;

      const display = extractReactionDisplay(
        normalizedContent,
        emojiTag ? [emojiTag] : undefined
      );
      upsertCachedEngagement(noteId, {
        ...EMPTY_NOTE_ENGAGEMENT,
        reactionCount: 1,
        viewerReacted: true,
        viewerReactionContent: normalizedContent === "+" ? undefined : normalizedContent,
        viewerReactionShortcode: display.kind === "custom-emoji" ? display.shortcode : undefined,
        viewerReactionEmojiUrl: display.kind === "custom-emoji" ? display.url : undefined,
        reactionAuthors: [normalizedViewer],
      });
      setEngagementVersion((v) => v + 1);
      void onLikePost(targetEvent, normalizedContent, emojiTag).catch(() => {});
    },
    [canWrite, onLikePost, normalizedViewer, onRequireSignIn]
  );

  const handleRepostAction = useCallback(
    (targetEvent: NostrEvent) => {
      if (!canWrite || !onRepostPost || !normalizedViewer) {
        onRequireSignIn?.();
        return;
      }
      const noteId = targetEvent.id.toLowerCase();
      const current = resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
      if (current.viewerReposted) return;
      upsertCachedEngagement(noteId, {
        ...EMPTY_NOTE_ENGAGEMENT,
        repostCount: 1,
        viewerReposted: true,
        repostAuthors: [normalizedViewer],
      });
      setEngagementVersion((v) => v + 1);
      void onRepostPost(targetEvent).catch(() => {});
    },
    [canWrite, onRepostPost, normalizedViewer, onRequireSignIn]
  );

  const handleZapAction = useCallback(
    (targetEvent: NostrEvent, itemAuthor?: PostAuthorMeta) => {
      onOpenZap?.({
        recipientPubKey: targetEvent.pubkey.toLowerCase(),
        recipientName: itemAuthor?.name,
        recipientNip05: itemAuthor?.nip05,
        recipientPicture: itemAuthor?.picture,
        recipientDistance: itemAuthor?.distance,
        recipientMutualCount: itemAuthor?.mutualCount,
        targetEvent,
      });
    },
    [onOpenZap]
  );

  const lastAppliedZapSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!lastPaidZap || lastPaidZap.seq === lastAppliedZapSeqRef.current) return;
    lastAppliedZapSeqRef.current = lastPaidZap.seq;
    const noteId = lastPaidZap.noteId.toLowerCase();
    const prev = engagementCache.get(noteId) ?? EMPTY_NOTE_ENGAGEMENT;
    upsertCachedEngagement(noteId, {
      ...EMPTY_NOTE_ENGAGEMENT,
      zapCount: prev.zapCount + 1,
      zapSats: prev.zapSats + lastPaidZap.amountSats,
      viewerZapped: true,
    });
    setEngagementVersion((v) => v + 1);
  }, [lastPaidZap]);

  const handleSubmitReply = useCallback(
    async (targetEvent: NostrEvent, content: string) => {
      if (!canWrite || !onReplyPost) {
        onRequireSignIn?.();
        return;
      }
      const signed = await onReplyPost(targetEvent, content).catch(() => null);
      if (!signed) return;
      const noteId = targetEvent.id.toLowerCase();
      upsertCachedEngagement(noteId, {
        ...EMPTY_NOTE_ENGAGEMENT,
        replyCount: 1,
        replyEvents: [signed],
      });
      setEngagementVersion((v) => v + 1);
    },
    [canWrite, onReplyPost, onRequireSignIn]
  );

  const resolveReplyAuthor = useCallback(
    (pk: string): PostAuthorMeta | undefined =>
      pk === normalizedPubKey ? author : resolvedAuthors[pk],
    [normalizedPubKey, author, resolvedAuthors]
  );

  const deferredNewCount = useMemo(
    () => countTabMatches(activeTab, currentBucket.deferredNewer),
    [activeTab, currentBucket.deferredNewer, countTabMatches]
  );

  const handleFlushDeferredNewer = useCallback(() => {
    const store = getOrCreateProfileBuckets(normalizedPubKey);
    const bucket = store[activeStream];
    if (bucket.deferredNewer.length === 0) return;
    bucket.events = mergeSortedEvents(bucket.events, bucket.deferredNewer);
    bucket.deferredNewer = [];
    setBuckets((prev) => ({
      ...prev,
      [activeStream]: { ...bucket },
    }));
    const scroller = getScrollContainer();
    if (scroller && sectionRef.current) {
      const targetTop = Math.max(0, sectionRef.current.offsetTop - 8);
      if (scroller.scrollTop > targetTop) {
        scroller.scrollTo({ top: targetTop, behavior: "smooth" });
      }
    }
  }, [normalizedPubKey, activeStream, getScrollContainer]);

  // Reset preserved page starts when switching tabs
  useEffect(() => {
    fullPageStartsRef.current = new Set();
  }, [activeTab]);

  const feedPages = useMemo(() => {
    const grouped = groupStableFeedPages(
      visibleItems,
      FEED_PAGE_CHUNK_SIZE,
      fullPageStartsRef.current
    );
    fullPageStartsRef.current = grouped.nextFullPageStarts;
    return grouped.pages;
  }, [visibleItems]);

  const isStreamLoading = loadingStreams[activeStream];
  const initialLoading =
    (!currentBucket.loaded && isStreamLoading && visibleItems.length === 0) ||
    ((activeTab === "reposts" || activeTab === "likes" || activeTab === "you") &&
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
            : activeTab === "you"
              ? "No interactions with you found."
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
        className="flex items-center gap-1 overflow-x-auto overscroll-x-contain no-scrollbar py-0.5 select-none"
      >
        {visibleTabs.map((tab) => {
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
        <div className="flex items-center justify-between gap-2 text-xs text-slate-500 py-1 select-none">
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
          {deferredNewCount > 0 && (
            <button
              type="button"
              data-testid="feed-new-posts-pill"
              onClick={handleFlushDeferredNewer}
              className="self-center px-3 py-1 rounded-full bg-violet-500/25 hover:bg-violet-500/35 border border-violet-400/50 text-[11px] font-semibold text-violet-100 transition-colors cursor-pointer"
            >
              ↑ Show {deferredNewCount} newer {deferredNewCount === 1 ? "post" : "posts"}
            </button>
          )}
          {feedPages.map((pageItems, pageIndex) => {
            const pageKey = pageItems[0]?.key ?? `page-${pageIndex}`;
            const sig = pageItems.map((it) => it.key).join("|");
            const complete =
              pageIndex < feedPages.length - 1 || pageItems.length === FEED_PAGE_CHUNK_SIZE;
            return (
              <FeedPageChunk key={pageKey} complete={complete} itemKeysSignature={sig}>
                {pageItems.map((item) => {
                  void engagementVersion;
                  const pk = item.event.pubkey.toLowerCase();
                  const noteId = item.event.id.toLowerCase();
                  const itemAuthor = pk === normalizedPubKey ? author : resolvedAuthors[pk];
                  const itemEngagement = resolveViewerEngagement(
                    engagementCache.get(noteId),
                    normalizedViewer
                  );
                  const repliesOpen = openReplyIds.has(noteId);
                  return (
                    <UserPostItem
                      key={item.key}
                      event={item.event}
                      author={itemAuthor}
                      contextBadge={item.contextBadge}
                      engagement={itemEngagement}
                      repliesOpen={repliesOpen}
                      repliesLoading={loadingReplyIds.has(noteId)}
                      canWrite={canWrite}
                      viewerPubKey={normalizedViewer}
                      resolveReplyAuthor={repliesOpen ? resolveReplyAuthor : undefined}
                      onToggleReplies={handleToggleReplies}
                      onLike={handleLikeAction}
                      onRepost={handleRepostAction}
                      onZap={handleZapAction}
                      onSubmitReply={handleSubmitReply}
                      onOpenMedia={onOpenMedia}
                      onOpenThread={onOpenThread}
                      onRequireSignIn={onRequireSignIn}
                      highlighted={highlightedId !== null && noteId === highlightedId}
                    />
                  );
                })}
              </FeedPageChunk>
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
