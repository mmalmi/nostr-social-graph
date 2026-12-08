<script lang="ts" module>
  import type { SnapshotStats } from "../../../src/hashtreeSnapshot";

  interface LiveSnapshotMeta {
    completedAt: number | null;
    fullSnapshotBytes: number;
    fullProfileDataBytes: number;
    stats: SnapshotStats | null;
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
            stats: snap.manifest.stats ?? null,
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
</script>

<script lang="ts">
  import mobileMeta from "../../../data/socialGraph.json";
  import expandedMeta from "../utils/expandedGraphMeta.json";
  import { graphClient } from "../worker/graphClient";
  import type { GraphStatusSnapshot } from "../worker/protocol";

  function formatMB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatCompactCount(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
    return value.toLocaleString();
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

  interface Props {
    status: GraphStatusSnapshot;
    embedded?: boolean;
  }

  let { status, embedded = false }: Props = $props();

  let includeProfiles = $state(true);
  let busyAction = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let liveMeta = $state<LiveSnapshotMeta | null>(cachedLiveSnapshotMeta);

  $effect(() => {
    if (liveMeta) return;
    let cancelled = false;
    void fetchLiveSnapshotMeta().then((meta) => {
      if (!cancelled && meta) liveMeta = meta;
    });
    return () => {
      cancelled = true;
    };
  });

  async function runAction(name: string, fn: () => Promise<unknown>) {
    busyAction = name;
    actionError = null;
    try {
      await fn();
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      busyAction = null;
    }
  }

  function handleSaveToFile() {
    void runAction("save", async () => {
      const buffer = await graphClient.exportBinary();
      const blob = new Blob([buffer], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "social_graph.bin";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });
  }

  function handleFileInput(merge: boolean) {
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
  }

  const progressPct = $derived(
    status.progressTotal > 0
      ? Math.min(100, Math.round((status.progressLoaded / status.progressTotal) * 100))
      : 0
  );
  const isBusy = $derived(status.loading || busyAction !== null);
  const compactLabel = `${formatCompactCount(mobileMeta.users)} · ${formatMB(mobileMeta.bytes)}`;
  const expandedLabel = `${formatCompactCount(expandedMeta.users)} · ${formatMB(expandedMeta.bytes)}`;
  const fullUsersCount = $derived(
    liveMeta?.stats?.users ??
      (status.datasetTier === "full" ? status.stats.users : expandedMeta.fullUsers)
  );
  const fullFollowsCount = $derived(
    liveMeta?.stats?.follows ??
      (status.datasetTier === "full" ? status.stats.follows : expandedMeta.fullFollows)
  );
  const fullProfilesCount = $derived(
    liveMeta?.stats?.profiles ??
      (status.profilesSource === "full" || status.profilesSource === "full-cached"
        ? status.profileCount
        : expandedMeta.fullProfiles)
  );
  const fullGraphMB = $derived(formatMB(liveMeta?.fullSnapshotBytes || status.fullSnapshotBytes));
  const fullProfilesMB = $derived(
    formatMB(liveMeta?.fullProfileDataBytes || status.fullProfileDataBytes)
  );
  const fullSnapshotDate = $derived(
    formatDate(
      liveMeta?.completedAt ?? (status.datasetTier === "full" ? status.graphCompletedAt : null)
    )
  );
  const currentSnapshotDate = $derived(formatDate(status.graphCompletedAt));
</script>

<div
  class={embedded
    ? "flex flex-col gap-4 select-none"
    : "flex flex-col gap-4 p-5 rounded-2xl border glass-panel select-none"}
>
  <div class="flex flex-row justify-between items-center gap-2">
    <span class="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
      Stored Graph Data
    </span>
    <span class="px-2.5 py-0.5 rounded-full glass-card text-[11px] font-medium text-slate-200">
      {status.datasetLabel}
    </span>
  </div>

  <div class="grid grid-cols-2 gap-2.5 text-sm">
    <div class="p-3 rounded-xl glass-card">
      <div class="text-xs text-slate-400">Users</div>
      <div class="text-lg font-bold text-slate-100">{status.stats.users.toLocaleString()}</div>
      {#if status.stats.totalIdentities > status.stats.users}
        <div class="text-[11px] text-slate-400">
          {status.stats.totalIdentities.toLocaleString()} total IDs
        </div>
      {/if}
    </div>

    <div class="p-3 rounded-xl glass-card">
      <div class="text-xs text-slate-400">Follow relationships</div>
      <div class="text-lg font-bold text-slate-100">{status.stats.follows.toLocaleString()}</div>
      <div class="text-[11px] text-slate-400">{status.stats.mutes.toLocaleString()} mutes</div>
    </div>

    <div class="p-3 rounded-xl glass-card">
      <div class="text-xs text-slate-400">Indexed profiles</div>
      <div class="text-lg font-bold text-slate-100">{status.profileCount.toLocaleString()}</div>
      <div class="text-[11px] text-slate-400">
        {status.profilesSource === "full" || status.profilesSource === "full-cached"
          ? "Live Hashtree full"
          : "Starter set"}
      </div>
    </div>

    <div class="p-3 rounded-xl glass-card">
      <div class="text-xs text-slate-400">Snapshot</div>
      <div class="text-base font-bold text-slate-100 leading-7 truncate">
        {currentSnapshotDate || (status.datasetBytes > 0 ? formatMB(status.datasetBytes) : "—")}
      </div>
      <div class="text-[11px] text-slate-400">
        {currentSnapshotDate && status.datasetBytes > 0
          ? formatMB(status.datasetBytes)
          : status.datasetTier === "custom"
            ? "Local file"
            : "Loaded locally"}
      </div>
    </div>
  </div>

  {#if status.loading && status.progressStage}
    <div class="flex flex-col gap-1.5 p-3 rounded-xl glass-card">
      <div class="flex items-center justify-between text-xs gap-2">
        <span class="font-medium truncate">{status.progressStage}</span>
        <div class="flex items-center gap-2 shrink-0">
          {#if status.progressTotal > 0}
            <span class="text-slate-400 tabular-nums">
              {formatMB(status.progressLoaded)} / {formatMB(status.progressTotal)} ({progressPct}%)
            </span>
          {/if}
          <button
            type="button"
            class="px-2 py-0.5 rounded-full text-[11px] text-slate-300 hover:text-white hover:bg-slate-800/70 transition-colors cursor-pointer"
            onclick={() => void graphClient.cancelDownload()}
          >
            Cancel
          </button>
        </div>
      </div>
      <div class="w-full h-1.5 rounded-full bg-slate-800/90 overflow-hidden">
        <div
          class={`h-full rounded-full bg-violet-400 transition-[width] duration-150 ${
            status.progressTotal > 0 ? "" : "w-1/3 animate-pulse"
          }`}
          style={status.progressTotal > 0 ? `width:${progressPct}%` : undefined}
        ></div>
      </div>
    </div>
  {/if}

  {#if status.error || actionError}
    <div class="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-xs text-rose-200">
      {actionError || status.error}
    </div>
  {/if}

  <div class="flex flex-col gap-2">
    <div class="text-xs font-semibold text-slate-400">Graph Dataset Size</div>
    <div class="flex flex-wrap gap-2">
      <button
        type="button"
        disabled={isBusy}
        class={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-50 ${
          status.datasetTier === "mobile" ? "glass-btn-primary" : "glass-btn"
        }`}
        onclick={() => void runAction("mobile", () => graphClient.loadPreset("mobile"))}
      >
        Compact ({compactLabel})
      </button>
      <button
        type="button"
        disabled={isBusy}
        class={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-50 ${
          status.datasetTier === "expanded" ? "glass-btn-primary" : "glass-btn"
        }`}
        onclick={() => void runAction("expanded", () => graphClient.loadPreset("expanded"))}
      >
        Expanded ({expandedLabel})
      </button>
    </div>

    <div class="p-3 rounded-xl bg-violet-500/15 border border-violet-400/35 flex flex-col gap-2 mt-1">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <div class="text-sm font-semibold text-slate-100">Full Nostr Graph (Live Hashtree)</div>
          <div class="text-xs text-slate-300/80">
            ~{formatCompactCount(fullUsersCount)} users · ~{formatCompactCount(fullFollowsCount)} follows ({fullGraphMB}, SHA-256 verified)
          </div>
          {#if fullSnapshotDate}
            <div data-testid="full-snapshot-date" class="text-[11px] text-violet-200/80 mt-0.5">
              Snapshot: {fullSnapshotDate}
            </div>
          {/if}
        </div>
        <button
          type="button"
          disabled={isBusy}
          class="px-3.5 py-1.5 rounded-full text-xs font-semibold glass-btn-primary cursor-pointer disabled:opacity-50"
          onclick={() => void runAction("full", () => graphClient.loadFullSnapshot(includeProfiles))}
        >
          {status.datasetTier === "full" ? "Refresh full graph" : `Load full (${fullGraphMB})`}
        </button>
      </div>
      <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
        <input
          type="checkbox"
          class="w-3.5 h-3.5 rounded accent-violet-500 cursor-pointer"
          bind:checked={includeProfiles}
        />
        <span>Also load ~{formatCompactCount(fullProfilesCount)} live profiles ({fullProfilesMB}) for full search &amp; graph labels</span>
      </label>
      {#if status.profilesSource !== "full" && status.profilesSource !== "full-cached"}
        <div>
          <button
            type="button"
            disabled={isBusy}
            class="text-xs font-medium text-violet-300 hover:text-violet-200 cursor-pointer disabled:opacity-50"
            onclick={() => void runAction("profiles", () => graphClient.loadFullProfiles())}
          >
            Load live profiles only ({fullProfilesMB}) →
          </button>
        </div>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap gap-2 pt-2 border-t border-slate-800/80">
    <button
      type="button"
      disabled={!status.ready || isBusy}
      class="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
      onclick={handleSaveToFile}
    >
      Save .bin
    </button>
    <button
      type="button"
      disabled={isBusy}
      class="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
      onclick={() => handleFileInput(false)}
    >
      Load .bin
    </button>
    <button
      type="button"
      disabled={!status.ready || isBusy}
      class="px-3 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer disabled:opacity-50"
      onclick={() => handleFileInput(true)}
    >
      Load &amp; merge
    </button>
  </div>
</div>
