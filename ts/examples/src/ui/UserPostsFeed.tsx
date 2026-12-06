import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import ProxyImg from "./ProxyImg";
import { UserName } from "./UserName";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
import { fetchUserPostsPage, subscribeLocalPostedNotes } from "../utils/liveNostr";
import {
  buildIrisNoteUrl,
  formatRelativeNoteTime,
  isReplyEvent,
  parseNoteContent,
} from "../utils/noteParser";

const INITIAL_PAGE_SIZE = 10;
const NEXT_PAGE_SIZE = 15;

interface UserPostItemProps {
  event: NostrEvent;
}

const UserPostItem: React.FC<UserPostItemProps> = React.memo(({ event }) => {
  const [expanded, setExpanded] = useState(false);
  const parsed = useMemo(() => parseNoteContent(event.content), [event.content]);
  const isReply = useMemo(() => isReplyEvent(event.tags), [event.tags]);
  const irisUrl = useMemo(() => buildIrisNoteUrl(event), [event.id, event.pubkey, event.kind]);
  const timeLabel = useMemo(() => formatRelativeNoteTime(event.created_at), [event.created_at]);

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
      className="rounded-xl glass-card p-3 flex flex-col gap-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex items-center gap-1.5 min-w-0">
          <a
            href={irisUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-slate-200 transition-colors"
            title={new Date(event.created_at * 1000).toLocaleString()}
          >
            {timeLabel}
          </a>
          {isReply && (
            <span className="px-1.5 py-0.5 rounded-full bg-slate-800/70 border border-slate-700/60 text-[10px] text-slate-300">
              Reply
            </span>
          )}
        </div>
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

      {parsed.media.length > 0 && (
        <div
          className={`grid gap-1.5 ${
            parsed.media.length > 1 ? "grid-cols-2" : "grid-cols-1"
          }`}
        >
          {parsed.media.map((item) =>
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
});

interface UserPostsFeedProps {
  pubKey: string;
}

function mergeSortedPosts(existing: NostrEvent[], incoming: NostrEvent[]): NostrEvent[] {
  const byId = new Map<string, NostrEvent>();
  for (const ev of existing) byId.set(ev.id, ev);
  for (const ev of incoming) byId.set(ev.id, ev);
  return Array.from(byId.values()).sort((a, b) =>
    b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
  );
}

export const UserPostsFeed: React.FC<UserPostsFeedProps> = ({ pubKey }) => {
  const normalizedPubKey = pubKey.toLowerCase();
  const [posts, setPosts] = useState<NostrEvent[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const activeFetchRef = useRef<{ cancel: () => void } | null>(null);
  const loadingRef = useRef(false);
  const hasMoreRef = useRef(true);
  const oldestTsRef = useRef<number | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const genRef = useRef(0);

  const loadPage = useCallback(
    (reset: boolean) => {
      if (!reset && (loadingRef.current || !hasMoreRef.current)) return;

      activeFetchRef.current?.cancel();
      const myGen = reset ? ++genRef.current : genRef.current;
      loadingRef.current = true;
      if (reset) {
        setInitialLoading(true);
        setLoadingMore(false);
        hasMoreRef.current = true;
        setHasMore(true);
        oldestTsRef.current = null;
        seenIdsRef.current = new Set();
        setPosts([]);
      } else {
        setLoadingMore(true);
      }

      const until = reset
        ? undefined
        : oldestTsRef.current !== null
          ? oldestTsRef.current - 1
          : undefined;
      const limit = reset ? INITIAL_PAGE_SIZE : NEXT_PAGE_SIZE;

      const req = fetchUserPostsPage(normalizedPubKey, {
        until,
        limit,
        timeoutMs: 3_500,
        onUpdate: (batch) => {
          if (myGen !== genRef.current) return;
          setPosts((prev) => mergeSortedPosts(prev, batch));
        },
      });
      activeFetchRef.current = req;

      void req.promise.then((pageEvents) => {
        if (myGen !== genRef.current) return;
        let newCount = 0;
        for (const ev of pageEvents) {
          if (!seenIdsRef.current.has(ev.id)) {
            seenIdsRef.current.add(ev.id);
            newCount++;
          }
          if (oldestTsRef.current === null || ev.created_at < oldestTsRef.current) {
            oldestTsRef.current = ev.created_at;
          }
        }
        setPosts((prev) => mergeSortedPosts(prev, pageEvents));
        const nextHasMore = newCount > 0 && pageEvents.length >= Math.min(3, limit);
        hasMoreRef.current = nextHasMore;
        setHasMore(nextHasMore);
        loadingRef.current = false;
        setInitialLoading(false);
        setLoadingMore(false);
      });
    },
    [normalizedPubKey]
  );

  useEffect(() => {
    loadPage(true);
    return () => {
      genRef.current++;
      activeFetchRef.current?.cancel();
      activeFetchRef.current = null;
    };
  }, [loadPage]);

  // Prepend optimistic local notes posted by this user immediately
  useEffect(() => {
    return subscribeLocalPostedNotes((event) => {
      if (event.kind !== 1 || event.pubkey.toLowerCase() !== normalizedPubKey) return;
      seenIdsRef.current.add(event.id);
      setPosts((prev) => mergeSortedPosts(prev, [event]));
      setInitialLoading(false);
    });
  }, [normalizedPubKey]);

  // Infinite scroll when the user scrolls near the bottom of the ProfileCard
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || initialLoading) return;
    const scrollRoot = sentinel.closest(".overflow-y-auto");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          loadPage(false);
        }
      },
      {
        root: scrollRoot instanceof Element ? scrollRoot : null,
        rootMargin: "220px 0px",
        threshold: 0.01,
      }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, initialLoading, posts.length, loadPage]);

  return (
    <section
      data-testid="profile-posts-section"
      aria-label="Posts"
      className="flex flex-col gap-2 pt-2.5 border-t border-slate-800/75"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="uppercase text-[11px] font-semibold tracking-wider text-slate-400">
          Posts
        </span>
        {posts.length > 0 && (
          <span className="text-[11px] text-slate-500 tabular-nums">{posts.length}</span>
        )}
      </div>

      {initialLoading && posts.length === 0 ? (
        <div className="flex flex-col gap-2">
          <div className="rounded-xl glass-card p-3 flex flex-col gap-2">
            <div className="h-2.5 w-14 rounded bg-slate-700/50 animate-pulse" />
            <div className="h-3 w-full rounded bg-slate-700/40 animate-pulse" />
            <div className="h-3 w-3/4 rounded bg-slate-700/40 animate-pulse" />
          </div>
          <div className="rounded-xl glass-card p-3 flex flex-col gap-2">
            <div className="h-2.5 w-12 rounded bg-slate-700/50 animate-pulse" />
            <div className="h-3 w-5/6 rounded bg-slate-700/40 animate-pulse" />
          </div>
        </div>
      ) : posts.length === 0 ? (
        <div className="text-xs text-slate-500 py-1">No recent posts found.</div>
      ) : (
        <div className="flex flex-col gap-2">
          {posts.map((event) => (
            <UserPostItem key={event.id} event={event} />
          ))}
          {hasMore && (
            <div ref={sentinelRef} className="py-1.5 text-center text-[11px] text-slate-500">
              {loadingMore ? "Loading older posts…" : ""}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
