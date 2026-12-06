import React, { useEffect, useState, useCallback } from "react";
import { HorizontalAvatarStrip } from "../ui/FollowAvatarStrip";
import { graphClient } from "../worker/graphClient";
import type { ExploreBucket } from "../worker/protocol";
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
    const fetchPage = useCallback(
      (offset: number, limit: number) =>
        graphClient.getDistanceUsersPage(distance, offset, limit, shuffleSeed, andAbove),
      [distance, shuffleSeed, andAbove]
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
        totalCount={count}
        resetKey={`${pubKey}:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}:${graphVersion}`}
        ready={ready}
        fetchPage={fetchPage}
        pageSize={PAGE_SIZE}
        avatarSize={avatarSize}
        selectedPubKey={selectedPubKey}
        showDistancePillOn3Plus={false}
        includeBioInTitle={false}
        className="flex flex-col gap-1 py-2.5"
        headerClassName="flex items-center justify-between gap-2 min-h-[22px] w-full overflow-hidden"
        stripClassName="flex items-center gap-2 overflow-x-auto overscroll-contain no-scrollbar py-2 px-1.5 min-h-[48px]"
        headerLeft={
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="inline-flex items-center justify-center min-w-[24px] h-6 px-1.5 rounded-full text-xs font-bold text-white shrink-0 tabular-nums"
              style={{
                backgroundColor: DISTANCE_PALETTE_CSS[Math.min(distance, DISTANCE_PALETTE_CSS.length - 1)],
              }}
            >
              {andAbove ? `${distance}+` : distance}
            </span>
            <span className="text-xs font-medium text-slate-300">{label}</span>
            <span className="text-xs font-semibold text-slate-100 tabular-nums">
              {count.toLocaleString()}
            </span>
          </div>
        }
      />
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
          ? "flex flex-col gap-2 select-none"
          : "flex flex-col gap-3 p-5 rounded-2xl border glass-panel select-none"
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
