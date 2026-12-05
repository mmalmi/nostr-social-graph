import React, { useEffect, useState, useCallback } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { Avatar } from "../ui/Avatar";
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

const SAMPLE_COUNT = 5;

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

  const loadBuckets = useCallback(async (reshuffle = false) => {
    try {
      const data = await graphClient.getExploreSummary(SAMPLE_COUNT, reshuffle);
      setBuckets(data);
    } catch (err) {
      console.warn("Failed to load follow distances:", err);
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    void loadBuckets(false);
  }, [pubKey, graphVersion, ready, loadBuckets]);

  return (
    <div
      className={
        embedded
          ? "flex flex-col gap-3"
          : "flex flex-col gap-3 p-5 rounded-2xl bg-base-100 border border-base-300/60 shadow-sm"
      }
    >
      <div className="flex flex-row justify-between items-center gap-2">
        <span className="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
          Graph by follow distance
        </span>
        {buckets.length > 0 && (
          <button
            type="button"
            className="px-2.5 py-0.5 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/50 text-xs font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
            onClick={() => void loadBuckets(true)}
          >
            Shuffle
          </button>
        )}
      </div>

      {!ready ? (
        <div className="flex flex-col gap-3 py-2">
          <div className="skeleton h-10 w-full rounded-xl" />
          <div className="skeleton h-10 w-full rounded-xl" />
          <div className="skeleton h-10 w-full rounded-xl" />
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
            <div
              key={b.distance}
              className="flex flex-row justify-between items-center py-3 gap-3"
            >
              <div className="flex items-center gap-3 min-w-[96px]">
                <span
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-sm font-bold text-white shrink-0"
                  style={{
                    backgroundColor: DISTANCE_PALETTE_CSS[Math.min(b.distance, 5)],
                  }}
                >
                  {b.distance}
                </span>
                <div>
                  <div className="font-semibold leading-tight">
                    {b.count.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-base-content/50">
                    {b.distance === 0 ? "Origin" : b.distance === 1 ? "Following" : `Degree ${b.distance}`}
                  </div>
                </div>
              </div>

              <div className="flex flex-row gap-1.5 items-center flex-wrap justify-end">
                {b.samples.map((user) => {
                  const isActive =
                    selectedPubKey !== undefined &&
                    user.pubKey.toLowerCase() === selectedPubKey.toLowerCase();
                  return (
                    <Link
                      key={user.pubKey}
                      className={`cursor-pointer rounded-full transition-transform hover:scale-105 ${
                        isActive ? "ring-2 ring-violet-400 ring-offset-1 ring-offset-[#0d1220]" : ""
                      }`}
                      to={`/${nip19.npubEncode(user.pubKey)}`}
                    >
                      <Avatar
                        width={embedded ? 32 : 38}
                        pubKey={user.pubKey}
                        name={user.name}
                        picture={user.picture}
                        distance={b.distance}
                        showBadge={b.distance <= 2}
                      />
                    </Link>
                  );
                })}
                {b.distance > 0 && b.count > b.samples.length && (
                  <span className="text-[11px] font-medium text-slate-400 pl-0.5 tabular-nums">
                    +{(b.count - b.samples.length).toLocaleString()}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default Explore;
