import React, { useEffect, useState, useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "../ui/Avatar";
import { UserName } from "../ui/UserName";
import { resolveDisplayName } from "../utils/coolName";
import { graphClient } from "../worker/graphClient";
import type { ExploreBucket, RelationUserItem } from "../worker/protocol";
import { DISTANCE_PALETTE_CSS } from "../graph/palette";

interface ExploreProps {
  pubKey: string;
  selectedPubKey?: string;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  embedded?: boolean;
  onResetToDefault: () => void;
}

const PAGE_SIZE = 24;

interface DistanceAvatarRowProps {
  distance: number;
  andAbove?: boolean;
  count: number;
  pubKey: string;
  selectedPubKey?: string;
  graphVersion: number;
  shuffleSeed: number;
  ready: boolean;
  avatarSize: number;
}

const DistanceAvatarRow: React.FC<DistanceAvatarRowProps> = React.memo(
  ({
    distance,
    andAbove = false,
    count,
    pubKey,
    selectedPubKey,
    graphVersion,
    shuffleSeed,
    ready,
    avatarSize,
  }) => {
    const [items, setItems] = useState<RelationUserItem[]>([]);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(false);
    const [hovered, setHovered] = useState<RelationUserItem | null>(null);

    const scrollRef = useRef<HTMLDivElement | null>(null);
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    const loadingRef = useRef(false);
    const offsetRef = useRef(0);
    const hasMoreRef = useRef(false);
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
          const page = await graphClient.getDistanceUsersPage(
            distance,
            nextOffset,
            PAGE_SIZE,
            shuffleSeed,
            andAbove
          );
          if (myGen !== genRef.current) return;
          offsetRef.current = nextOffset + page.items.length;
          hasMoreRef.current = page.hasMore;
          setHasMore(page.hasMore);
          setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
        } catch (err) {
          console.warn(`Failed to load distance ${distance} users:`, err);
        } finally {
          if (myGen === genRef.current) {
            loadingRef.current = false;
            setLoading(false);
          }
        }
      },
      [distance, andAbove, shuffleSeed, ready]
    );

    useEffect(() => {
      setHovered(null);
      if (!ready || count === 0) {
        genRef.current++;
        offsetRef.current = 0;
        hasMoreRef.current = false;
        setItems([]);
        setHasMore(false);
        return;
      }
      if (scrollRef.current) scrollRef.current.scrollLeft = 0;
      offsetRef.current = 0;
      hasMoreRef.current = false;
      void loadMore(true);
    }, [pubKey, distance, count, graphVersion, shuffleSeed, ready, loadMore]);

    // Update avatars/names in place as live kind 0 profile metadata arrives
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

    // Horizontal infinite scroll sentinel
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
        { root, rootMargin: "0px 160px 0px 0px", threshold: 0.01 }
      );
      observer.observe(sentinel);
      return () => observer.disconnect();
    }, [hasMore, items.length, loadMore]);

    const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (!el) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
        el.scrollLeft += e.deltaY;
      }
    }, []);

    const handleScroll = useCallback(() => {
      const el = scrollRef.current;
      if (!el || !hasMoreRef.current || loadingRef.current) return;
      if (el.scrollLeft + el.clientWidth >= el.scrollWidth - 160) {
        void loadMore(false);
      }
    }, [loadMore]);

    const normalizedSelected = selectedPubKey?.toLowerCase();
    const label =
      distance === 0
        ? "Origin"
        : distance === 1
          ? "Following"
          : andAbove
            ? `Degree ${distance}+`
            : `Degree ${distance}`;

    return (
      <div className="flex flex-col gap-1 py-2.5">
        <div className="flex items-center justify-between gap-2 min-h-[22px]">
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="inline-flex items-center justify-center min-w-[24px] h-6 px-1 rounded-full text-xs font-bold text-white shrink-0"
              style={{
                backgroundColor: DISTANCE_PALETTE_CSS[Math.min(distance, 5)],
              }}
            >
              {andAbove ? `${distance}+` : distance}
            </span>
            <span className="text-xs font-medium text-slate-300">{label}</span>
            <span className="text-xs font-semibold text-slate-100 tabular-nums">
              {count.toLocaleString()}
            </span>
          </div>
          {hovered && (
            <div className="flex items-center gap-1.5 min-w-0 text-[11px] justify-end">
              <UserName
                pubKey={hovered.pubKey}
                name={hovered.name}
                nip05={hovered.nip05}
                className="truncate max-w-[130px]"
              />
            </div>
          )}
        </div>

        <div
          ref={scrollRef}
          onWheel={handleWheel}
          onScroll={handleScroll}
          onMouseLeave={() => setHovered(null)}
          className="flex items-center gap-2 overflow-x-auto no-scrollbar py-1 px-0.5 min-h-[44px]"
        >
          {items.map((user) => {
            const isActive =
              normalizedSelected !== undefined && user.pubKey.toLowerCase() === normalizedSelected;
            const resolved = resolveDisplayName(user.name, user.pubKey, user.nip05);
            return (
              <Link
                key={user.pubKey}
                to={`/${nip19.npubEncode(user.pubKey)}`}
                title={resolved.text}
                onMouseEnter={() => setHovered(user)}
                onFocus={() => setHovered(user)}
                className={`relative shrink-0 cursor-pointer rounded-full transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 ${
                  isActive ? "ring-2 ring-violet-400 ring-offset-1 ring-offset-[#0d1220]" : ""
                }`}
              >
                <Avatar
                  width={avatarSize}
                  pubKey={user.pubKey}
                  name={user.name}
                  nip05={user.nip05}
                  picture={user.picture}
                  distance={distance}
                  followedByFriendsCount={user.followedByFriendsCount}
                  showBadge={distance <= 2}
                  showTooltip={false}
                />
              </Link>
            );
          })}
          {hasMore && (
            <div ref={sentinelRef} className="shrink-0 w-6 h-8 flex items-center justify-center">
              {loading && <span className="loading loading-spinner loading-xs text-slate-400" />}
            </div>
          )}
        </div>
      </div>
    );
  }
);

const Explore: React.FC<ExploreProps> = ({
  pubKey,
  selectedPubKey,
  isDefaultRoot,
  graphVersion,
  ready,
  embedded = false,
  onResetToDefault,
}) => {
  const [buckets, setBuckets] = useState<ExploreBucket[]>([]);
  const [shuffleSeed, setShuffleSeed] = useState(0);

  const loadBuckets = useCallback(async () => {
    try {
      const data = await graphClient.getExploreSummary(0, false);
      setBuckets(data);
    } catch (err) {
      console.warn("Failed to load follow distances:", err);
    }
  }, []);

  useEffect(() => {
    setShuffleSeed(0);
  }, [pubKey]);

  useEffect(() => {
    if (!ready) return;
    void loadBuckets();
  }, [pubKey, graphVersion, ready, loadBuckets]);

  const handleShuffle = useCallback(() => {
    setShuffleSeed((prev) => {
      const next = ((Math.random() * 0xffffffff) >>> 0) || 1;
      return next === prev ? ((prev + 1) >>> 0) || 1 : next;
    });
  }, []);

  return (
    <div
      className={
        embedded
          ? "flex flex-col gap-2"
          : "flex flex-col gap-3 p-5 rounded-2xl bg-base-100 border border-base-300/60 shadow-sm"
      }
    >
      <div className="flex flex-row justify-between items-center gap-2">
        <span className="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
          Graph by follow distance
        </span>
        {buckets.length > 1 && (
          <button
            type="button"
            className="px-2.5 py-0.5 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/50 text-xs font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
            onClick={handleShuffle}
          >
            Shuffle
          </button>
        )}
      </div>

      {!ready ? (
        <div className="flex flex-col gap-3 py-2">
          <div className="skeleton h-14 w-full rounded-xl" />
          <div className="skeleton h-14 w-full rounded-xl" />
          <div className="skeleton h-14 w-full rounded-xl" />
        </div>
      ) : buckets.length <= 1 ? (
        <div className="flex flex-col items-center gap-2.5 py-4 px-2 text-center">
          <div className="text-base-content/60 text-sm">
            No reachable follows from this perspective.
          </div>
          {!isDefaultRoot && (
            <button
              type="button"
              onClick={onResetToDefault}
              className="btn btn-sm btn-primary rounded-full"
            >
              Reset to default graph
            </button>
          )}
        </div>
      ) : (
        <div className="divide-y divide-slate-800/80">
          {buckets.map((b) => (
            <DistanceAvatarRow
              key={b.andAbove ? `${b.distance}+` : b.distance}
              distance={b.distance}
              andAbove={b.andAbove}
              count={b.count}
              pubKey={pubKey}
              selectedPubKey={selectedPubKey}
              graphVersion={graphVersion}
              shuffleSeed={shuffleSeed}
              ready={ready}
              avatarSize={embedded ? 34 : 38}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default Explore;
