import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "./Avatar";
import { UserName } from "./UserName";
import { resolveDisplayName } from "../utils/coolName";
import { DISTANCE_PALETTE_CSS } from "../graph/palette";
import { graphClient } from "../worker/graphClient";
import type { RelationKind, RelationUserItem } from "../worker/protocol";

const PAGE_SIZE = 32;

function abbreviateBio(about?: string, maxChars = 84): string {
  if (!about) return "";
  const compact = about.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const chars = Array.from(compact);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…` : compact;
}

function distanceSummaryLabel(distance: number, followedByFriendsCount: number): string {
  if (distance === 0) return "0° · Origin";
  if (distance === 1) return "1° · Following";
  if (distance === 2) {
    return followedByFriendsCount > 0 ? `2° · ${followedByFriendsCount} mutual` : "2°";
  }
  if (distance < 1000) return `${distance}°`;
  return "Outside graph";
}

export function useHorizontalWheelScroll(
  ref: React.RefObject<HTMLDivElement | null>,
  active = true
): void {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [ref, active]);
}

export const AvatarStripHoverPreview: React.FC<{
  user: Pick<RelationUserItem, "pubKey" | "name" | "nip05" | "distance">;
  showDegree?: boolean;
}> = ({ user, showDegree = true }) => (
  <div
    data-testid="avatar-strip-hover-preview"
    className="flex flex-1 items-center justify-end gap-1.5 min-w-0 text-[11px] overflow-hidden"
  >
    <UserName
      pubKey={user.pubKey}
      name={user.name}
      nip05={user.nip05}
      className="min-w-0 truncate"
    />
    {showDegree && (
      <span
        data-testid="avatar-strip-hover-degree"
        className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full bg-slate-800/80 border border-slate-700/70 text-[10px] font-medium text-slate-200 tabular-nums"
      >
        {user.distance < 1000 ? (
          <>
            <span
              className="inline-block w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor: DISTANCE_PALETTE_CSS[Math.min(user.distance, 5)],
              }}
            />
            {user.distance}°
          </>
        ) : (
          <span className="text-slate-400">∞</span>
        )}
      </span>
    )}
  </div>
);

interface FollowAvatarStripProps {
  pubKey: string;
  relation: RelationKind;
  label: string;
  totalCount: number;
  graphVersion: number;
  ready: boolean;
  testId?: string;
}

export const FollowAvatarStrip: React.FC<FollowAvatarStripProps> = ({
  pubKey,
  relation,
  label,
  totalCount,
  graphVersion,
  ready,
  testId,
}) => {
  const initialCached = graphClient.getCachedFirstRelationsPage(pubKey, relation);
  const [items, setItems] = useState<RelationUserItem[]>(() => initialCached?.items ?? []);
  const [hasMore, setHasMore] = useState<boolean>(() => initialCached?.hasMore ?? false);
  const [loading, setLoading] = useState(false);
  const [hovered, setHovered] = useState<RelationUserItem | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingRef = useRef(false);
  const offsetRef = useRef(initialCached?.items.length ?? 0);
  const hasMoreRef = useRef(initialCached?.hasMore ?? false);
  const genRef = useRef(0);

  const loadMore = useCallback(
    async (reset = false) => {
      if (!ready) return;
      if (!reset && (loadingRef.current || !hasMoreRef.current)) return;
      const myGen = reset ? ++genRef.current : genRef.current;
      const nextOffset = reset ? 0 : offsetRef.current;

      loadingRef.current = true;
      setLoading(true);
      try {
        const page = await graphClient.getRelationsPage(pubKey, relation, nextOffset, PAGE_SIZE);
        if (myGen !== genRef.current) return;
        offsetRef.current = nextOffset + page.items.length;
        hasMoreRef.current = page.hasMore;
        setHasMore(page.hasMore);
        setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
      } catch (err) {
        console.warn(`Failed to load ${relation}:`, err);
      } finally {
        if (myGen === genRef.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [pubKey, relation, ready]
  );

  // Reset & fetch first page whenever target user or graph changes (atomic swap without clearing items mid-fetch)
  useEffect(() => {
    setHovered(null);
    if (!ready || totalCount === 0) {
      genRef.current++;
      offsetRef.current = 0;
      hasMoreRef.current = false;
      setItems([]);
      setHasMore(false);
      return;
    }
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
    const cached = graphClient.getCachedFirstRelationsPage(pubKey, relation);
    if (cached) {
      genRef.current++;
      offsetRef.current = cached.items.length;
      hasMoreRef.current = cached.hasMore;
      setItems(cached.items);
      setHasMore(cached.hasMore);
      return;
    }
    offsetRef.current = 0;
    hasMoreRef.current = false;
    void loadMore(true);
  }, [pubKey, relation, totalCount, graphVersion, ready, loadMore]);

  // Update avatar / name in place if live kind 0 profile arrives while viewing
  useEffect(() => {
    return graphClient.subscribeProfiles((profile) => {
      const pk = profile.pubKey.toLowerCase();
      setItems((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          if (item.pubKey !== pk) return item;
          changed = true;
          return {
            ...item,
            name: profile.name || item.name,
            nip05: profile.nip05 ?? item.nip05,
            picture: profile.picture ?? item.picture,
            about: profile.about ?? item.about,
          };
        });
        return changed ? next : prev;
      });
    });
  }, []);

  // Horizontal infinite scroll observer
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadMore(false);
        }
      },
      { root, rootMargin: "0px 140px 0px 0px", threshold: 0.01 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, items.length, loadMore]);

  useHorizontalWheelScroll(scrollRef, totalCount > 0);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !hasMoreRef.current || loadingRef.current) return;
    if (el.scrollLeft + el.clientWidth >= el.scrollWidth - 160) {
      void loadMore(false);
    }
  }, [loadMore]);

  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 min-h-[18px] w-full overflow-hidden">
        <div className="flex items-center gap-1.5 text-xs shrink-0">
          <span className="text-slate-400 font-medium">{label}</span>
          <span className="font-semibold text-slate-100 tabular-nums">
            {totalCount.toLocaleString()}
          </span>
        </div>
        {hovered && <AvatarStripHoverPreview user={hovered} />}
      </div>

      {totalCount > 0 && (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          onMouseLeave={() => setHovered(null)}
          className="flex items-center gap-2 overflow-x-auto overscroll-contain no-scrollbar py-1.5 px-0.5 min-h-[46px]"
        >
          {items.map((user) => {
            const resolved = resolveDisplayName(user.name, user.pubKey, user.nip05);
            const distText = distanceSummaryLabel(user.distance, user.followedByFriendsCount);
            const bioSnippet = abbreviateBio(user.about);
            const nativeTitle = bioSnippet
              ? `${resolved.text} (${distText}) — ${bioSnippet}`
              : `${resolved.text} (${distText})`;
            return (
              <Link
                key={user.pubKey}
                to={`/${nip19.npubEncode(user.pubKey)}`}
                title={nativeTitle}
                onMouseEnter={() => setHovered(user)}
                onFocus={() => setHovered(user)}
                className="relative shrink-0 rounded-full transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              >
                <Avatar
                  width={34}
                  pubKey={user.pubKey}
                  name={user.name}
                  nip05={user.nip05}
                  picture={user.picture}
                  distance={user.distance}
                  followedByFriendsCount={user.followedByFriendsCount}
                  showBadge={user.distance <= 2}
                  showTooltip={false}
                />
                {user.distance >= 3 && user.distance < 1000 && (
                  <span
                    className="pointer-events-none absolute -top-0.5 -right-0.5 z-10 inline-flex items-center justify-center h-[14px] min-w-[14px] px-0.5 rounded-full text-[8.5px] font-bold text-slate-950 shadow-sm leading-none"
                    style={{
                      backgroundColor: DISTANCE_PALETTE_CSS[Math.min(user.distance, 5)],
                    }}
                  >
                    {user.distance}°
                  </span>
                )}
              </Link>
            );
          })}
          {hasMore && (
            <div ref={sentinelRef} className="shrink-0 w-6 h-8 flex items-center justify-center">
              {loading && <span className="loading loading-spinner loading-xs text-slate-400" />}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
