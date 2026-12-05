import React, { useState } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphStatusSnapshot } from "../worker/protocol";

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
  const fullGraphMB = formatMB(status.fullSnapshotBytes);
  const fullProfilesMB = formatMB(status.fullProfileDataBytes);

  return (
    <div
      className={
        embedded
          ? "flex flex-col gap-4"
          : "flex flex-col gap-4 p-5 rounded-2xl bg-base-100 border border-base-300/60 shadow-sm"
      }
    >
      <div className="flex flex-row justify-between items-center gap-2">
        <span className="uppercase text-xs text-base-content/55 font-bold tracking-wider">
          Stored Graph Data
        </span>
        <span className="badge badge-outline badge-sm">
          {status.datasetLabel}
        </span>
      </div>

      {/* Live metrics grid */}
      <div className="grid grid-cols-2 gap-3 text-sm">
        <div className="p-3 rounded-xl bg-base-200/70">
          <div className="text-xs text-base-content/55">Users</div>
          <div className="text-lg font-bold">
            {status.stats.users.toLocaleString()}
          </div>
          {status.stats.totalIdentities > status.stats.users && (
            <div className="text-[11px] text-base-content/45">
              {status.stats.totalIdentities.toLocaleString()} total IDs
            </div>
          )}
        </div>

        <div className="p-3 rounded-xl bg-base-200/70">
          <div className="text-xs text-base-content/55">Follow relationships</div>
          <div className="text-lg font-bold">
            {status.stats.follows.toLocaleString()}
          </div>
          <div className="text-[11px] text-base-content/45">
            {status.stats.mutes.toLocaleString()} mutes
          </div>
        </div>

        <div className="p-3 rounded-xl bg-base-200/70">
          <div className="text-xs text-base-content/55">Indexed profiles</div>
          <div className="text-lg font-bold">
            {status.profileCount.toLocaleString()}
          </div>
          <div className="text-[11px] text-base-content/45">
            {status.profilesSource === "full" || status.profilesSource === "full-cached"
              ? "Live Hashtree full"
              : "Starter set"}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-base-200/70">
          <div className="text-xs text-base-content/55">Engine speed</div>
          <div className="text-lg font-bold">
            {status.decodeMs > 0 ? `${status.decodeMs} ms` : "—"}
          </div>
          <div className="text-[11px] text-base-content/45">
            {status.datasetBytes > 0 ? formatMB(status.datasetBytes) : ""}
            {status.bfsMs > 0 ? ` · BFS ${status.bfsMs} ms` : ""}
          </div>
        </div>
      </div>

      {/* Download / Index progress bar */}
      {status.loading && status.progressStage && (
        <div className="flex flex-col gap-1.5 p-3 rounded-xl bg-base-200">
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
            className={`px-3 py-1.5 rounded-full text-xs font-medium border backdrop-blur-md transition-colors cursor-pointer disabled:opacity-50 ${
              status.datasetTier === "mobile"
                ? "bg-violet-500/32 border-violet-400/60 text-white"
                : "bg-slate-800/60 border-slate-600/55 text-slate-200 hover:bg-slate-700/70"
            }`}
            onClick={() => void runAction("mobile", () => graphClient.loadPreset("mobile"))}
          >
            Compact (26k · 1.4 MB)
          </button>
          <button
            type="button"
            disabled={isBusy}
            className={`px-3 py-1.5 rounded-full text-xs font-medium border backdrop-blur-md transition-colors cursor-pointer disabled:opacity-50 ${
              status.datasetTier === "expanded"
                ? "bg-violet-500/32 border-violet-400/60 text-white"
                : "bg-slate-800/60 border-slate-600/55 text-slate-200 hover:bg-slate-700/70"
            }`}
            onClick={() => void runAction("expanded", () => graphClient.loadPreset("expanded"))}
          >
            Expanded (120k · 5.6 MB)
          </button>
        </div>

        {/* Full Nostr Graph (as large as possible!) */}
        <div className="p-3 rounded-xl bg-violet-500/12 border border-violet-400/30 backdrop-blur-md flex flex-col gap-2 mt-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <div className="text-sm font-semibold">Full Nostr Graph (Live Hashtree)</div>
              <div className="text-xs text-base-content/65">
                ~363k+ users · ~17.4M+ follows ({fullGraphMB}, SHA-256 verified)
              </div>
            </div>
            <button
              type="button"
              disabled={isBusy}
              className="px-3.5 py-1.5 rounded-full text-xs font-semibold bg-violet-500/32 hover:bg-violet-500/45 border border-violet-400/60 text-white backdrop-blur-md transition-colors cursor-pointer disabled:opacity-50"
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
          className="btn btn-neutral btn-xs rounded-full"
          onClick={handleSaveToFile}
        >
          Save .bin
        </button>
        <button
          type="button"
          disabled={isBusy}
          className="btn btn-neutral btn-xs rounded-full"
          onClick={() => handleFileInput(false)}
        >
          Load .bin
        </button>
        <button
          type="button"
          disabled={!status.ready || isBusy}
          className="btn btn-neutral btn-xs rounded-full"
          onClick={() => handleFileInput(true)}
        >
          Load &amp; merge
        </button>
        {status.graphCompletedAt && (
          <span className="ml-auto text-[11px] text-base-content/45 self-center">
            Snapshot: {formatDate(status.graphCompletedAt)}
          </span>
        )}
      </div>
    </div>
  );
};

export default Stats;
