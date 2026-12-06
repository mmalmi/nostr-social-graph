import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "./Avatar";
import { DistancePill } from "./Badge";
import { UserName } from "./UserName";
import {
  useHorizontalWheelScroll,
  useInfiniteScrollSentinel,
} from "../hooks/useInfiniteScroll";
import { resolveDisplayName } from "../utils/coolName";
import { DISTANCE_PALETTE_CSS } from "../graph/palette";
import { graphClient } from "../worker/graphClient";
import type { RelationKind, RelationsPage, RelationUserItem } from "../worker/protocol";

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

export { useHorizontalWheelScroll };

export const AvatarStripHoverPreview: React.FC<{
  user: Pick<RelationUserItem, "pubKey" | "name" | "nip05" | "distance"> & {
    followedByFriendsCount?: number;
  };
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
      <DistancePill
        distance={user.distance}
        followedByFriendsCount={user.followedByFriendsCount}
        testId="avatar-strip-hover-degree"
      />
    )}
  </div>
);

interface AvatarStripTileProps {
  user: RelationUserItem;
  avatarSize: number;
  isActive: boolean;
  showDistancePillOn3Plus: boolean;
  includeBioInTitle: boolean;
  onHover: (user: RelationUserItem) => void;
}

const AvatarStripTile: React.FC<AvatarStripTileProps> = React.memo(
  ({ user, avatarSize, isActive, showDistancePillOn3Plus, includeBioInTitle, onHover }) => {
    const npub = useMemo(() => {
      try {
        return nip19.npubEncode(user.pubKey);
      } catch {
        return user.pubKey;
      }
    }, [user.pubKey]);

    const nativeTitle = useMemo(() => {
      const resolved = resolveDisplayName(user.name, user.pubKey, user.nip05);
      const distText = distanceSummaryLabel(user.distance, user.followedByFriendsCount);
      const bioSnippet = includeBioInTitle ? abbreviateBio(user.about) : "";
      return bioSnippet
        ? `${resolved.text} (${distText}) — ${bioSnippet}`
        : `${resolved.text} (${distText})`;
    }, [user.name, user.pubKey, user.nip05, user.distance, user.followedByFriendsCount, user.about, includeBioInTitle]);

    const handleHover = useCallback(() => onHover(user), [onHover, user]);

    return (
      <Link
        to={`/${npub}`}
        title={nativeTitle}
        onMouseEnter={handleHover}
        onFocus={handleHover}
        className={`relative shrink-0 rounded-full transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 ${
          isActive ? "ring-2 ring-violet-400 ring-offset-1 ring-offset-[#0d1220]" : ""
        }`}
      >
        <Avatar
          width={avatarSize}
          pubKey={user.pubKey}
          name={user.name}
          nip05={user.nip05}
          picture={user.picture}
          distance={user.distance}
          followedByFriendsCount={user.followedByFriendsCount}
          showBadge={user.distance <= 2}
          showTooltip={false}
        />
        {showDistancePillOn3Plus && user.distance >= 3 && user.distance < 1000 && (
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
  }
);

export interface HorizontalAvatarStripProps {
  headerLeft: React.ReactNode;
  totalCount: number;
  resetKey: string;
  ready: boolean;
  fetchPage: (offset: number, limit: number) => Promise<RelationsPage>;
  getCachedFirstPage?: () => RelationsPage | undefined;
  pageSize?: number;
  avatarSize?: number;
  selectedPubKey?: string;
  showDistancePillOn3Plus?: boolean;
  includeBioInTitle?: boolean;
  className?: string;
  headerClassName?: string;
  stripClassName?: string;
  testId?: string;
}

/**
 * Shared optimized horizontal infinite-scrolling avatar strip used by
 * ProfileCard relation rows (Following, Known followers, Mute list, Muted by)
 * and follow-distance rows.
 */
export const HorizontalAvatarStrip: React.FC<HorizontalAvatarStripProps> = React.memo(
  ({
    headerLeft,
    totalCount,
    resetKey,
    ready,
    fetchPage,
    getCachedFirstPage,
    pageSize = PAGE_SIZE,
    avatarSize = 34,
    selectedPubKey,
    showDistancePillOn3Plus = true,
    includeBioInTitle = true,
    className = "flex flex-col gap-1",
    headerClassName = "flex items-center justify-between gap-2 min-h-[18px] w-full overflow-hidden",
    stripClassName = "flex items-center gap-2 overflow-x-auto overscroll-contain no-scrollbar py-2 px-1.5 min-h-[50px]",
    testId,
  }) => {
    const initialCached = ready ? getCachedFirstPage?.() : undefined;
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
    const pubKeyIndexRef = useRef<Map<string, number>>(new Map());
    const fetchPageRef = useRef(fetchPage);
    fetchPageRef.current = fetchPage;
    const getCachedRef = useRef(getCachedFirstPage);
    getCachedRef.current = getCachedFirstPage;

    // Keep O(1) pubkey lookup map synced for instant live kind 0 updates without scanning all items
    useEffect(() => {
      const idxMap = new Map<string, number>();
      for (let i = 0; i < items.length; i++) {
        idxMap.set(items[i].pubKey.toLowerCase(), i);
      }
      pubKeyIndexRef.current = idxMap;
    }, [items]);

    const loadMore = useCallback(
      async (reset = false) => {
        if (!ready) return;
        if (!reset && (loadingRef.current || !hasMoreRef.current)) return;
        const myGen = reset ? ++genRef.current : genRef.current;
        const nextOffset = reset ? 0 : offsetRef.current;

        loadingRef.current = true;
        setLoading(true);
        try {
          const page = await fetchPageRef.current(nextOffset, pageSize);
          if (myGen !== genRef.current) return;
          offsetRef.current = nextOffset + page.items.length;
          hasMoreRef.current = page.hasMore;
          setHasMore(page.hasMore);
          setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
        } catch (err) {
          console.warn("Failed to load avatar strip page:", err);
        } finally {
          if (myGen === genRef.current) {
            loadingRef.current = false;
            setLoading(false);
          }
        }
      },
      [ready, pageSize]
    );

    // Atomic reset/fetch when identity, filter, or graph version changes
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
      const cached = getCachedRef.current?.();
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
    }, [resetKey, totalCount, ready, loadMore]);

    // O(1) membership check on live kind 0 profile metadata arrivals
    useEffect(() => {
      return graphClient.subscribeProfiles((profile) => {
        const pk = profile.pubKey.toLowerCase();
        if (!pubKeyIndexRef.current.has(pk)) return;
        setItems((prev) => {
          const idx = pubKeyIndexRef.current.get(pk);
          if (idx === undefined || prev[idx]?.pubKey.toLowerCase() !== pk) return prev;
          const item = prev[idx];
          const nextName = profile.name || item.name;
          const nextNip05 = profile.nip05 ?? item.nip05;
          const nextPic = profile.picture ?? item.picture;
          const nextAbout = profile.about ?? item.about;
          if (
            nextName === item.name &&
            nextNip05 === item.nip05 &&
            nextPic === item.picture &&
            nextAbout === item.about
          ) {
            return prev;
          }
          const copy = prev.slice();
          copy[idx] = {
            ...item,
            name: nextName,
            nip05: nextNip05,
            picture: nextPic,
            about: nextAbout,
          };
          return copy;
        });
      });
    }, []);

    useHorizontalWheelScroll(scrollRef, totalCount > 0);

    const handleLoadNext = useCallback(() => {
      void loadMore(false);
    }, [loadMore]);

    useInfiniteScrollSentinel({
      sentinelRef,
      rootRef: scrollRef,
      enabled: totalCount > 0 && hasMore,
      axis: "horizontal",
      prefetchPx: 160,
      recheckKey: items.length,
      onLoadMore: handleLoadNext,
    });

    const normalizedSelected = selectedPubKey?.toLowerCase();

    return (
      <div data-testid={testId} className={`select-none ${className}`}>
        <div className={headerClassName}>
          {headerLeft}
          {hovered && <AvatarStripHoverPreview user={hovered} />}
        </div>

        {totalCount > 0 && (
          <div
            ref={scrollRef}
            onMouseLeave={() => setHovered(null)}
            className={stripClassName}
          >
            {items.map((user) => (
              <AvatarStripTile
                key={user.pubKey}
                user={user}
                avatarSize={avatarSize}
                isActive={
                  normalizedSelected !== undefined &&
                  user.pubKey.toLowerCase() === normalizedSelected
                }
                showDistancePillOn3Plus={showDistancePillOn3Plus}
                includeBioInTitle={includeBioInTitle}
                onHover={setHovered}
              />
            ))}
            {hasMore && (
              <div ref={sentinelRef} className="shrink-0 w-6 h-8 flex items-center justify-center">
                {loading && <span className="loading loading-spinner loading-xs text-slate-400" />}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }
);

interface FollowAvatarStripProps {
  pubKey: string;
  relation: RelationKind;
  label: string;
  totalCount: number;
  graphVersion: number;
  shuffleSeed?: number;
  ready: boolean;
  testId?: string;
}

export const FollowAvatarStrip: React.FC<FollowAvatarStripProps> = ({
  pubKey,
  relation,
  label,
  totalCount,
  graphVersion,
  shuffleSeed = 0,
  ready,
  testId,
}) => {
  const fetchPage = useCallback(
    (offset: number, limit: number) =>
      graphClient.getRelationsPage(pubKey, relation, offset, limit, shuffleSeed),
    [pubKey, relation, shuffleSeed]
  );
  const getCachedFirstPage = useCallback(
    () => (shuffleSeed === 0 ? graphClient.getCachedFirstRelationsPage(pubKey, relation) : undefined),
    [pubKey, relation, shuffleSeed]
  );

  return (
    <HorizontalAvatarStrip
      testId={testId}
      totalCount={totalCount}
      resetKey={`${pubKey}:${relation}:${shuffleSeed}:${graphVersion}`}
      ready={ready}
      fetchPage={fetchPage}
      getCachedFirstPage={getCachedFirstPage}
      headerLeft={
        <div className="flex items-center gap-1.5 text-xs shrink-0">
          <span className="text-slate-400 font-medium">{label}</span>
          <span className="font-semibold text-slate-100 tabular-nums">
            {totalCount.toLocaleString()}
          </span>
        </div>
      }
    />
  );
};

interface DistanceAvatarStripProps {
  distance: number;
  andAbove?: boolean;
  count: number;
  pubKey: string;
  graphVersion: number;
  shuffleSeed?: number;
  ready: boolean;
  testId?: string;
}

export const DistanceAvatarStrip: React.FC<DistanceAvatarStripProps> = React.memo(
  ({
    distance,
    andAbove = false,
    count,
    pubKey,
    graphVersion,
    shuffleSeed = 0,
    ready,
    testId,
  }) => {
    const fetchPage = useCallback(
      (offset: number, limit: number) =>
        graphClient.getDistanceUsersPage(distance, offset, limit, shuffleSeed, andAbove),
      [distance, shuffleSeed, andAbove]
    );
    const getCachedFirstPage = useCallback(
      () => (shuffleSeed === 0 ? graphClient.getCachedFirstDistancePage(distance, andAbove) : undefined),
      [distance, andAbove, shuffleSeed]
    );

    const label =
      distance === 0
        ? "Origin"
        : distance === 1
          ? "Following"
          : andAbove
            ? `Degree ${distance}+`
            : `Degree ${distance}`;

    return (
      <HorizontalAvatarStrip
        testId={testId ?? `profile-distance-${andAbove ? `${distance}-plus` : distance}-strip`}
        totalCount={count}
        resetKey={`${pubKey}:dist:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}:${graphVersion}`}
        ready={ready}
        fetchPage={fetchPage}
        getCachedFirstPage={getCachedFirstPage}
        pageSize={24}
        avatarSize={34}
        showDistancePillOn3Plus={false}
        headerClassName="flex items-center justify-between gap-2 min-h-[20px] w-full overflow-hidden"
        headerLeft={
          <div className="flex items-center gap-1.5 text-xs shrink-0">
            <span
              className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold text-white shrink-0 tabular-nums"
              style={{
                backgroundColor:
                  DISTANCE_PALETTE_CSS[Math.min(distance, DISTANCE_PALETTE_CSS.length - 1)],
              }}
            >
              {andAbove ? `${distance}+` : distance}
            </span>
            <span className="text-slate-400 font-medium">{label}</span>
            <span className="font-semibold text-slate-100 tabular-nums">
              {count.toLocaleString()}
            </span>
          </div>
        }
      />
    );
  }
);
