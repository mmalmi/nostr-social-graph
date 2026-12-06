import React, { useEffect, useState } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphStatusSnapshot } from "../worker/protocol";

interface LiveSnapshotMeta {
  completedAt: number | null;
  fullSnapshotBytes: number;
  fullProfileDataBytes: number;
}

let cachedLiveSnapshotMeta: LiveSnapshotMeta | null = null;
let liveSnapshotMetaPromise: Promise<LiveSnapshotMeta | null> | null = null;

function fetchLiveSnapshotMeta(): Promise<LiveSnapshotMeta | null> {
  if (cachedLiveSnapshotMeta) return Promise.resolve(cachedLiveSnapshotMeta);
  if (!liveSnapshotMetaPromise) {
    liveSnapshotMetaPromise = (async () => {
      try {
        const { openGraphSnapshot } = await import("../../../src/hashtreeSnapshot");
        const snap = await openGraphSnapshot();
        const meta: LiveSnapshotMeta = {
          completedAt: snap.manifest.graph_completed_at || snap.manifest.generated_at || null,
          fullSnapshotBytes: snap.manifest.files["social-graph-v4.bin"]?.size ?? 0,
          fullProfileDataBytes: snap.manifest.files["profile-data.json"]?.size ?? 0,
        };
        cachedLiveSnapshotMeta = meta;
        return meta;
      } catch {
        return null;
      } finally {
        liveSnapshotMetaPromise = null;
      }
    })();
  }
  return liveSnapshotMetaPromise;
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(unixSeconds: number | null): string {
  if (!unixSeconds) return "";
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

const Stats: React.FC<{ status: GraphStatusSnapshot; embedded?: boolean }> = ({
  status,
  embedded = false,
}) => {
  const [includeProfiles, setIncludeProfiles] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [liveMeta, setLiveMeta] = useState<LiveSnapshotMeta | null>(() => cachedLiveSnapshotMeta);

  useEffect(() => {
    if (liveMeta) return;
    let cancelled = false;
    void fetchLiveSnapshotMeta().then((meta) => {
      if (!cancelled && meta) setLiveMeta(meta);
    });
    return () => {
      cancelled = true;
    };
  }, [liveMeta]);

  const runAction = async (name: string, fn: () => Promise<unknown>) => {
    setBusyAction(name);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveToFile = () =>
    runAction("save", async () => {
      const buffer = await graphClient.exportBinary();
      const blob = new Blob([buffer], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "social_graph.bin";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

  const handleFileInput = (merge: boolean) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".bin";
    input.multiple = false;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      void runAction(merge ? "merge" : "load", async () => {
        const buffer = await file.arrayBuffer();
        await graphClient.loadBinary(buffer, merge, file.name);
      });
    };
    input.click();
  };

  const progressPct =
    status.progressTotal > 0
      ? Math.min(100, Math.round((status.progressLoaded / status.progressTotal) * 100))
      : 0;

  const isBusy = status.loading || busyAction !== null;
  const fullGraphMB = formatMB(liveMeta?.fullSnapshotBytes || status.fullSnapshotBytes);
  const fullProfilesMB = formatMB(liveMeta?.fullProfileDataBytes || status.fullProfileDataBytes);
  const fullSnapshotDate = formatDate(
    liveMeta?.completedAt ?? (status.datasetTier === "full" ? status.graphCompletedAt : null)
  );
  const currentSnapshotDate = formatDate(status.graphCompletedAt);

  return (
    <div
      className={
        embedded
          ? "flex flex-col gap-4 select-none"
          : "flex flex-col gap-4 p-5 rounded-2xl border glass-panel select-none"
      }
    >
      <div className="flex flex-row justify-between items-center gap-2">
        <span className="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
          Stored Graph Data
        </span>
        <span className="px-2.5 py-0.5 rounded-full glass-card text-[11px] font-medium text-slate-200">
          {status.datasetLabel}
        </span>
      </div>

      {/* Live metrics grid */}
      <div className="grid grid-cols-2 gap-2.5 text-sm">
        <div className="p-3 rounded-xl glass-card">
          <div className="text-xs text-slate-400">Users</div>
          <div className="text-lg font-bold text-slate-100">
            {status.stats.users.toLocaleString()}
          </div>
          {status.stats.totalIdentities > status.stats.users && (
            <div className="text-[11px] text-slate-400">
              {status.stats.totalIdentities.toLocaleString()} total IDs
            </div>
          )}
        </div>

        <div className="p-3 rounded-xl glass-card">
          <div className="text-xs text-slate-400">Follow relationships</div>
          <div className="text-lg font-bold text-slate-100">
            {status.stats.follows.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400">
            {status.stats.mutes.toLocaleString()} mutes
          </div>
        </div>

        <div className="p-3 rounded-xl glass-card">
          <div className="text-xs text-slate-400">Indexed profiles</div>
          <div className="text-lg font-bold text-slate-100">
            {status.profileCount.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400">
            {status.profilesSource === "full" || status.profilesSource === "full-cached"
              ? "Live Hashtree full"
              : "Starter set"}
          </div>
        </div>

        <div className="p-3 rounded-xl glass-card">
          <div className="text-xs text-slate-400">Snapshot</div>
          <div className="text-base font-bold text-slate-100 leading-7 truncate">
            {currentSnapshotDate || (status.datasetBytes > 0 ? formatMB(status.datasetBytes) : "—")}
          </div>
          <div className="text-[11px] text-slate-400">
            {currentSnapshotDate && status.datasetBytes > 0
              ? formatMB(status.datasetBytes)
              : status.datasetTier === "custom"
                ? "Local file"
                : "Loaded locally"}
          </div>
        </div>
      </div>

      {/* Download / Index progress bar */}
      {status.loading && status.progressStage && (
        <div className="flex flex-col gap-1.5 p-3 rounded-xl glass-card">
          <div className="flex items-center justify-between text-xs gap-2">
            <span className="font-medium truncate">{status.progressStage}</span>
            <div className="flex items-center gap-2 shrink-0">
              {status.progressTotal > 0 && (
                <span className="text-base-content/60">
                  {formatMB(status.progressLoaded)} / {formatMB(status.progressTotal)} ({progressPct}%)
                </span>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => void graphClient.cancelDownload()}
              >
                Cancel
              </button>
            </div>
          </div>
          <progress
            className="progress progress-primary w-full"
            value={status.progressTotal > 0 ? progressPct : undefined}
            max={100}
          />
        </div>
      )}

      {(status.error || actionError) && (
        <div className="alert alert-error text-xs py-2 rounded-xl">
          <span>{actionError || status.error}</span>
        </div>
      )}

      {/* Dataset size presets */}
      <div className="flex flex-col gap-2">
        <div className="text-xs font-semibold text-base-content/65">
          Graph Dataset Size
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isBusy}
            className={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-50 ${
              status.datasetTier === "mobile" ? "glass-btn-primary" : "glass-btn"
            }`}
            onClick={() => void runAction("mobile", () => graphClient.loadPreset("mobile"))}
          >
            Compact (26k · 1.4 MB)
          </button>
          <button
            type="button"
            disabled={isBusy}
            className={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-50 ${
              status.datasetTier === "expanded" ? "glass-btn-primary" : "glass-btn"
            }`}
            onClick={() => void runAction("expanded", () => graphClient.loadPreset("expanded"))}
          >
            Expanded (120k · 5.6 MB)
          </button>
        </div>

        {/* Full Nostr Graph (as large as possible!) */}
        <div className="p-3 rounded-xl bg-violet-500/15 border border-violet-400/35 flex flex-col gap-2 mt-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <div className="text-sm font-semibold text-slate-100">Full Nostr Graph (Live Hashtree)</div>
              <div className="text-xs text-slate-300/80">
                ~363k+ users · ~17.4M+ follows ({fullGraphMB}, SHA-256 verified)
              </div>
              {fullSnapshotDate && (
                <div data-testid="full-snapshot-date" className="text-[11px] text-violet-200/80 mt-0.5">
                  Snapshot: {fullSnapshotDate}
                </div>
              )}
            </div>
            <button
              type="button"
              disabled={isBusy}
              className="px-3.5 py-1.5 rounded-full text-xs font-semibold glass-btn-primary cursor-pointer disabled:opacity-50"
              onClick={() =>
                void runAction("full", () => graphClient.loadFullSnapshot(includeProfiles))
              }
            >
              {status.datasetTier === "full" ? "Refresh full graph" : `Load full (${fullGraphMB})`}
            </button>
          </div>
          <label className="flex items-center gap-2 text-xs text-base-content/70 cursor-pointer select-none">
            <input
              type="checkbox"
              className="checkbox checkbox-xs checkbox-primary"
              checked={includeProfiles}
              onChange={(e) => setIncludeProfiles(e.target.checked)}
            />
            <span>Also load ~197k live profiles ({fullProfilesMB}) for full search &amp; graph labels</span>
          </label>
          {status.profilesSource !== "full" && status.profilesSource !== "full-cached" && (
            <div>
              <button
                type="button"
                disabled={isBusy}
                className="btn btn-ghost btn-xs px-0 text-primary"
                onClick={() => void runAction("profiles", () => graphClient.loadFullProfiles())}
              >
                Load live profiles only ({fullProfilesMB}) →
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Local binary file operations */}
      <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-800/80">
        <button
          type="button"
          disabled={!status.ready || isBusy}
          className="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
          onClick={handleSaveToFile}
        >
          Save .bin
        </button>
        <button
          type="button"
          disabled={isBusy}
          className="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
          onClick={() => handleFileInput(false)}
        >
          Load .bin
        </button>
        <button
          type="button"
          disabled={!status.ready || isBusy}
          className="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
          onClick={() => handleFileInput(true)}
        >
          Load &amp; merge
        </button>
      </div>
    </div>
  );
};

export default Stats;
