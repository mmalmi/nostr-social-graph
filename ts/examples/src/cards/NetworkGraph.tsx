import React, { useEffect, useRef, useState, useCallback } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphDirection, VisualGraphPayload } from "../worker/protocol";
import type { LayoutWorkerOut } from "../graph/layoutWorker";
import { Avatar } from "../ui/Avatar";
import { resolveDisplayName } from "../utils/coolName";
import {
  DISTANCE_PALETTE_CSS,
  EDGE_INCOMING_CSS,
  EDGE_MUTUAL_CSS,
  EDGE_OUTGOING_CSS,
  NetworkGraphRenderer,
  type GraphColorMode,
  type SpotlightSummary,
} from "../graph/webglRenderer";
import type {
  LiveActivityStats,
  LiveEventCategory,
  LiveNostrActivityStream,
  LiveStreamMode,
} from "../utils/liveActivityStream";

interface LiveWhisperItem {
  id: number;
  ts: number;
  category: LiveEventCategory;
  srcIdx: number;
  srcPubKey: string;
  srcName: string;
  srcIsPlaceholder: boolean;
  srcPicture: string | null;
  dstIdx?: number;
  dstPubKey?: string;
  dstName?: string;
  dstIsPlaceholder?: boolean;
  dstPicture?: string | null;
}

const LIVE_CATEGORY_META: Record<
  LiveEventCategory,
  { glyph: string; color: string; title: string }
> = {
  note: { glyph: "", color: "#4df0ff", title: "Note" },
  zap: { glyph: "⚡", color: "#ffde3d", title: "Zap" },
  reaction: { glyph: "♥", color: "#ff70a3", title: "Reaction" },
  repost: { glyph: "↗", color: "#38f2a6", title: "Repost" },
  other: { glyph: "", color: "#c7adff", title: "Event" },
};

const LIVE_WHISPER_TTL_MS = 9_000;
const LIVE_WHISPER_MAX = 3;

export type MobileSheetState = "closed" | "compact" | "expanded";

interface NetworkGraphProps {
  rootPubKey: string;
  selectedPubKey: string;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  leftPanelOpen?: boolean;
  mobileSheetState?: MobileSheetState;
  headerLeft?: React.ReactNode;
  headerRight?: React.ReactNode;
  onSelectUser: (pubKey: string) => void;
  onViewAsUser: (pubKey: string) => void;
  onResetToDefault: () => void;
  onClickBackground?: () => void;
}

const NODE_LIMIT_OPTIONS = [1000, 3000, 5000, 10000, 15000, 25000, 50000, 100000] as const;

function defaultNodeLimit(): number {
  if (typeof window !== "undefined" && window.innerWidth < 768) return 5000;
  return 25000;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

const CHIP_BASE =
  "shrink-0 whitespace-nowrap h-8 px-2.5 rounded-full text-xs font-medium border shadow-md backdrop-blur-md transition-colors cursor-pointer flex items-center gap-1.5";
const CHIP_INACTIVE =
  "bg-[#0e1322]/88 border-slate-700/80 text-slate-200 hover:bg-slate-800/95 hover:text-white";

const NetworkGraph: React.FC<NetworkGraphProps> = ({
  rootPubKey,
  selectedPubKey,
  isDefaultRoot,
  graphVersion,
  ready,
  leftPanelOpen = false,
  mobileSheetState = "closed",
  headerLeft,
  headerRight,
  onSelectUser,
  onViewAsUser,
  onResetToDefault,
  onClickBackground,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<NetworkGraphRenderer | null>(null);
  const layoutWorkerRef = useRef<Worker | null>(null);
  const liveStreamRef = useRef<LiveNostrActivityStream | null>(null);
  const graphDataRef = useRef<VisualGraphPayload | null>(null);
  const runIdRef = useRef(0);
  const lastGraphClickPubKeyRef = useRef<string | null>(null);
  const prevSyncedPubKeyRef = useRef<string>(selectedPubKey);
  const whisperHoveredRef = useRef(false);

  const [showDistance, setShowDistance] = useState(2);
  const [nodeLimit, setNodeLimit] = useState<number>(defaultNodeLimit);
  const [direction, setDirection] = useState<GraphDirection>("outbound");
  const [colorMode, setColorMode] = useState<GraphColorMode>("clusters");
  const [showAvatars, setShowAvatars] = useState(true);
  const [is3D, setIs3D] = useState(false);
  const [liveMode, setLiveMode] = useState<LiveStreamMode>("live");
  const [liveStats, setLiveStats] = useState<LiveActivityStats | null>(null);
  const [liveFeed, setLiveFeed] = useState<LiveWhisperItem[]>([]);
  const liveFeedSeqRef = useRef(0);
  const [paused, setPaused] = useState(false);
  const [settled, setSettled] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [fps, setFps] = useState(0);
  const [hasSelection, setHasSelection] = useState(false);
  const [spotlight, setSpotlight] = useState<SpotlightSummary | null>(null);
  const [clusterCount, setClusterCount] = useState(0);

  const [meta, setMeta] = useState<{
    nodeCount: number;
    edgeCount: number;
    userCountByDistance: number[];
    extractMs: number;
  }>({
    nodeCount: 0,
    edgeCount: 0,
    userCountByDistance: [],
    extractMs: 0,
  });

  const onSelectRef = useRef(onSelectUser);
  onSelectRef.current = onSelectUser;
  const onClickBackgroundRef = useRef(onClickBackground);
  onClickBackgroundRef.current = onClickBackground;

  // Mount WebGL renderer & layout worker once
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const labelCanvas = labelCanvasRef.current;
    if (!glCanvas || !labelCanvas) return;

    const renderer = new NetworkGraphRenderer(glCanvas, labelCanvas, {
      onClickNode: (index) => {
        const d = graphDataRef.current;
        if (d && d.pubKeys[index]) {
          lastGraphClickPubKeyRef.current = d.pubKeys[index];
          onSelectRef.current(d.pubKeys[index]);
        }
      },
      onClickBackground: () => {
        onClickBackgroundRef.current?.();
      },
      onSelectionChange: (index) => {
        setHasSelection(index >= 0);
      },
      onSpotlightChange: (summary) => {
        setSpotlight(summary);
      },
      onClustersChange: (clusters) => {
        setClusterCount(clusters.length);
      },
      onFps: (val) => setFps(val),
    });
    rendererRef.current = renderer;

    const layoutWorker = new Worker(new URL("../graph/layoutWorker.ts", import.meta.url), {
      type: "module",
    });
    layoutWorker.onmessage = (event: MessageEvent<LayoutWorkerOut>) => {
      const msg = event.data;
      if (msg.runId !== runIdRef.current) return;
      if (msg.type === "clusters") {
        renderer.setClusters(msg.clusterIds, msg.clusterCount, msg.clusterSizes);
      } else if (msg.type === "positions") {
        renderer.updatePositions(msg.positions);
        setSettled(msg.settled);
      }
    };
    layoutWorkerRef.current = layoutWorker;

    const ro = new ResizeObserver(() => renderer.resize());
    if (containerRef.current) ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      liveStreamRef.current?.destroy();
      liveStreamRef.current = null;
      layoutWorker.postMessage({ type: "stop" });
      layoutWorker.terminate();
      layoutWorkerRef.current = null;
      renderer.destroy();
      rendererRef.current = null;
    };
  }, []);

  // Escape clears spotlight first, then closes active selection / overlay panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (spotlight) {
        rendererRef.current?.clearSpotlight();
      } else if (hasSelection) {
        rendererRef.current?.clearSelection();
        onClickBackgroundRef.current?.();
      } else {
        onClickBackgroundRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spotlight, hasSelection]);

  // Sync external active-user selection (Search / Explore / URL / Close card) into graph
  useEffect(() => {
    const prev = prevSyncedPubKeyRef.current;
    prevSyncedPubKeyRef.current = selectedPubKey;
    if (selectedPubKey === prev) return;

    if (!selectedPubKey) {
      rendererRef.current?.clearSelection();
      return;
    }

    if (lastGraphClickPubKeyRef.current === selectedPubKey) {
      lastGraphClickPubKeyRef.current = null;
      return;
    }

    if (selectedPubKey === rootPubKey) {
      rendererRef.current?.clearSpotlight();
    } else {
      rendererRef.current?.setSelectedPubKey(selectedPubKey, true);
    }
  }, [selectedPubKey, rootPubKey]);

  useEffect(() => {
    rendererRef.current?.setMode(is3D);
    layoutWorkerRef.current?.postMessage({ type: "setMode", is3D });
  }, [is3D]);

  useEffect(() => {
    rendererRef.current?.setColorMode(colorMode);
  }, [colorMode]);

  useEffect(() => {
    rendererRef.current?.setShowAvatars(showAvatars);
  }, [showAvatars]);

  // Auto-expire old live whisper items (paused while cursor hovers the whisper strip)
  useEffect(() => {
    if (liveFeed.length === 0) return;
    const timer = setInterval(() => {
      if (whisperHoveredRef.current) return;
      const cutoff = Date.now() - LIVE_WHISPER_TTL_MS;
      setLiveFeed((prev) => {
        const next = prev.filter((item) => item.ts > cutoff);
        return next.length === prev.length ? prev : next;
      });
    }, 1200);
    return () => clearInterval(timer);
  }, [liveFeed.length]);

  // Lazily connect nostr-pubsub (relays + P2P FIPS/WebRTC) for live star twinkles & mention comets
  useEffect(() => {
    if (!ready) return;
    if (liveMode === "off") {
      liveStreamRef.current?.setMode("off");
      rendererRef.current?.clearLiveEffects();
      setLiveStats(null);
      setLiveFeed([]);
      return;
    }

    let cancelled = false;
    const existing = liveStreamRef.current;
    if (existing) {
      if (graphDataRef.current) {
        existing.setGraphIndex(graphDataRef.current.pubKeys);
      }
      existing.setMode(liveMode);
      return;
    }

    const pushWhisper = (
      srcIdx: number,
      category: LiveEventCategory,
      dstIdx?: number
    ) => {
      if (whisperHoveredRef.current) return;
      const d = graphDataRef.current;
      if (!d || !d.pubKeys[srcIdx]) return;
      const srcPubKey = d.pubKeys[srcIdx];
      const srcResolved = resolveDisplayName(d.names[srcIdx], srcPubKey, d.nip05s[srcIdx]);
      const srcPicture = d.pictures[srcIdx] ?? null;
      const hasDst = dstIdx !== undefined && Boolean(d.pubKeys[dstIdx]);
      const dstPubKey = hasDst ? d.pubKeys[dstIdx!] : undefined;
      const dstResolved = hasDst
        ? resolveDisplayName(d.names[dstIdx!], dstPubKey!, d.nip05s[dstIdx!])
        : undefined;
      const dstPicture = hasDst ? (d.pictures[dstIdx!] ?? null) : undefined;
      const now = Date.now();
      const id = ++liveFeedSeqRef.current;

      setLiveFeed((prev) => {
        if (whisperHoveredRef.current) return prev;
        const filtered = prev.filter(
          (item) =>
            now - item.ts < LIVE_WHISPER_TTL_MS &&
            !(item.srcPubKey === srcPubKey && item.dstPubKey === dstPubKey && item.category === category)
        );
        return [
          {
            id,
            ts: now,
            category,
            srcIdx,
            srcPubKey,
            srcName: srcResolved.text,
            srcIsPlaceholder: srcResolved.isPlaceholder,
            srcPicture,
            dstIdx: hasDst ? dstIdx : undefined,
            dstPubKey,
            dstName: dstResolved?.text,
            dstIsPlaceholder: dstResolved?.isPlaceholder,
            dstPicture,
          },
          ...filtered,
        ].slice(0, LIVE_WHISPER_MAX);
      });
    };

    import("../utils/liveActivityStream")
      .then(({ LIVE_CATEGORY_RGB, LiveNostrActivityStream }) => {
        if (cancelled) return;
        let stream = liveStreamRef.current;
        if (!stream) {
          stream = new LiveNostrActivityStream({
            onTwinkle: (nodeIdx, category, fromP2P) => {
              const catMeta = LIVE_CATEGORY_META[category];
              rendererRef.current?.triggerTwinkle(
                nodeIdx,
                LIVE_CATEGORY_RGB[category],
                fromP2P ? 1.25 : 1.0,
                catMeta.glyph
              );
              pushWhisper(nodeIdx, category);
            },
            onMention: (srcIdx, dstIdx, category) => {
              const catMeta = LIVE_CATEGORY_META[category];
              rendererRef.current?.triggerMention(
                srcIdx,
                dstIdx,
                LIVE_CATEGORY_RGB[category],
                catMeta.glyph
              );
              pushWhisper(srcIdx, category, dstIdx);
            },
            onStats: (stats) => setLiveStats(stats),
          });
          liveStreamRef.current = stream;
        }
        if (graphDataRef.current) {
          stream.setGraphIndex(graphDataRef.current.pubKeys);
        }
        stream.setMode(liveMode);
      })
      .catch((err) => {
        console.warn("Live Nostr stream unavailable:", err);
      });

    return () => {
      cancelled = true;
    };
  }, [ready, liveMode]);

  useEffect(() => {
    layoutWorkerRef.current?.postMessage({ type: "setPaused", paused });
  }, [paused]);

  // Extract visual subgraph from graphWorker and start Louvain + Barnes-Hut layout in layoutWorker
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const myRunId = ++runIdRef.current;
    setExtracting(true);
    setSettled(false);
    setHasSelection(false);
    setSpotlight(null);

    const t0 = performance.now();
    graphClient
      .extractVisualSubgraph({
        maxDistance: showDistance,
        nodeLimit,
        direction,
        focusPubKey: selectedPubKey || rootPubKey,
      })
      .then((payload) => {
        if (cancelled || myRunId !== runIdRef.current) return;
        const extractMs = +(performance.now() - t0).toFixed(1);
        graphDataRef.current = payload;
        rendererRef.current?.clearLiveEffects();
        rendererRef.current?.setGraph(payload);
        if (selectedPubKey && selectedPubKey !== rootPubKey) {
          rendererRef.current?.setSelectedPubKey(selectedPubKey, false);
        }
        liveStreamRef.current?.setGraphIndex(payload.pubKeys);
        setLiveFeed([]);
        setMeta({
          nodeCount: payload.nodeCount,
          edgeCount: payload.edgeCount,
          userCountByDistance: payload.userCountByDistance,
          extractMs,
        });
        setExtracting(false);

        const distancesCopy = payload.distances.slice();
        const followersCopy = payload.followerCounts.slice();
        const edgesCopy = payload.edges.slice();
        const flagsCopy = payload.edgeFlags.slice();

        layoutWorkerRef.current?.postMessage(
          {
            type: "start",
            runId: myRunId,
            nodeCount: payload.nodeCount,
            rootIndex: payload.rootIndex,
            is3D,
            distances: distancesCopy,
            followerCounts: followersCopy,
            edges: edgesCopy,
            edgeFlags: flagsCopy,
          },
          [distancesCopy.buffer, followersCopy.buffer, edgesCopy.buffer, flagsCopy.buffer]
        );
      })
      .catch((err) => {
        if (!cancelled) {
          console.error("Failed to extract visual subgraph:", err);
          setExtracting(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [ready, rootPubKey, graphVersion, showDistance, nodeLimit, direction]);

  const handleNodeLimitChange = useCallback(
    (nextLimit: number) => {
      setNodeLimit(nextLimit);
      let availableAtCurrent = 0;
      for (let d = 0; d <= showDistance && d < meta.userCountByDistance.length; d++) {
        availableAtCurrent += meta.userCountByDistance[d] ?? 0;
      }
      if (nextLimit > availableAtCurrent && showDistance < 3 && (meta.userCountByDistance[3] ?? 0) > 0) {
        setShowDistance(3);
      }
    },
    [showDistance, meta.userCountByDistance]
  );

  const cycleDirection = useCallback(() => {
    setDirection((prev) =>
      prev === "outbound" ? "mutual" : prev === "mutual" ? "all" : "outbound"
    );
  }, []);

  const cycleLiveMode = useCallback(() => {
    setLiveMode((prev) =>
      prev === "live" ? "all" : prev === "all" ? "p2p" : prev === "p2p" ? "off" : "live"
    );
  }, []);

  const liveButtonLabel =
    liveMode === "live"
      ? "Live"
      : liveMode === "all"
        ? "Live: All"
        : liveMode === "p2p"
          ? "P2P"
          : "Live: Off";

  const liveActive = liveMode !== "off";
  const liveConnected =
    (liveStats?.connectedRelays ?? 0) > 0 || (liveStats?.peerCount ?? 0) > 0;

  const handleSelectWhisperUser = useCallback(
    (pubKey: string, nodeIdx: number) => {
      lastGraphClickPubKeyRef.current = pubKey;
      rendererRef.current?.setSelectedPubKey(pubKey);
      rendererRef.current?.triggerTwinkle(nodeIdx, [0.95, 0.98, 1.0], 1.0);
      onSelectRef.current(pubKey);
    },
    []
  );

  const handleWhisperMouseEnter = useCallback(() => {
    whisperHoveredRef.current = true;
  }, []);

  const handleWhisperMouseLeave = useCallback(() => {
    whisperHoveredRef.current = false;
    const minTs = Date.now() - (LIVE_WHISPER_TTL_MS - 2400);
    setLiveFeed((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (item.ts < minTs) {
          changed = true;
          return { ...item, ts: minTs };
        }
        return item;
      });
      return changed ? next : prev;
    });
  }, []);

  const directionLabel =
    direction === "outbound" ? "Follows" : direction === "mutual" ? "Mutual" : "All links";

  const isEmptyGraph = ready && !extracting && meta.nodeCount <= 1;
  const desktopLeftShift = leftPanelOpen ? "md:left-[348px] xl:left-[376px]" : "md:left-4";
  const hideOnMobileSheet = mobileSheetState !== "closed" ? "hidden md:flex" : "flex";

  const controlChips = (
    <>
      {meta.userCountByDistance.map((count, d) => {
        if (d === 0 || count <= 0 || d > 4) return null;
        const active = showDistance === d;
        return (
          <button
            key={d}
            type="button"
            onClick={() => setShowDistance(d)}
            className={`${CHIP_BASE} ${
              active
                ? "bg-violet-600/95 border-violet-400/70 text-white"
                : CHIP_INACTIVE
            }`}
            title={`Show up to ${d}° follow distance (${count.toLocaleString()} accounts)`}
          >
            <span
              className="inline-block w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: DISTANCE_PALETTE_CSS[Math.min(d, 5)] }}
            />
            <span>{d}°</span>
            <span className="opacity-75 hidden 2xl:inline">{formatCompact(count)}</span>
          </button>
        );
      })}

      <button
        type="button"
        onClick={() => setColorMode((m) => (m === "clusters" ? "distance" : "clusters"))}
        className={`${CHIP_BASE} ${
          colorMode === "clusters"
            ? "bg-emerald-950/85 border-emerald-500/55 text-emerald-200 hover:bg-emerald-900/90"
            : "bg-sky-950/85 border-sky-500/55 text-sky-200 hover:bg-sky-900/90"
        }`}
        title={
          colorMode === "clusters"
            ? "Colored by community cluster (brightness = follow distance). Click for pure follow-distance colors."
            : "Colored by follow distance from root. Click for community clusters."
        }
      >
        {colorMode === "clusters" ? "Clusters" : "Distance"}
      </button>

      <button
        type="button"
        onClick={cycleLiveMode}
        className={`${CHIP_BASE} ${
          liveMode === "p2p"
            ? "bg-violet-950/85 border-violet-500/60 text-violet-200"
            : liveActive
              ? "bg-cyan-950/85 border-cyan-500/55 text-cyan-200"
              : CHIP_INACTIVE
        }`}
        title="Live Nostr activity via nostr-pubsub (click to cycle: Live → All → P2P → Off)"
      >
        <span
          className={`inline-block w-1.5 h-1.5 rounded-full ${
            !liveActive
              ? "bg-slate-500"
              : liveConnected
                ? liveMode === "p2p"
                  ? "bg-violet-400 animate-pulse"
                  : "bg-emerald-400 animate-pulse"
                : "bg-amber-400 animate-pulse"
          }`}
        />
        <span>{liveButtonLabel}</span>
      </button>

      <button
        type="button"
        onClick={() => setIs3D((v) => !v)}
        className={`${CHIP_BASE} ${
          is3D
            ? "bg-violet-950/90 border-violet-500/60 text-violet-200"
            : CHIP_INACTIVE
        }`}
        title={
          is3D
            ? "Switch to 2D map view (pan & zoom to cursor)"
            : "Switch to 3D free-fly view (scroll to fly, drag to look, WASD/QE)"
        }
      >
        {is3D ? "3D" : "2D"}
      </button>

      <select
        aria-label="Node render limit"
        value={nodeLimit}
        onChange={(e) => handleNodeLimitChange(Number(e.target.value))}
        className="shrink-0 h-8 px-2.5 rounded-full text-xs font-medium bg-[#0e1322]/88 border border-slate-700/80 text-slate-200 shadow-md backdrop-blur-md focus:outline-none focus:border-violet-500 cursor-pointer"
      >
        {NODE_LIMIT_OPTIONS.map((opt) => (
          <option key={opt} value={opt} className="bg-slate-900 text-slate-100">
            {formatCompact(opt)}
          </option>
        ))}
      </select>

      <button
        type="button"
        onClick={cycleDirection}
        className={`${CHIP_BASE} ${CHIP_INACTIVE}`}
        title="Cycle edge filter: Follows / Mutual / All links"
      >
        {directionLabel}
      </button>

      <button
        type="button"
        onClick={() => setShowAvatars((v) => !v)}
        className={`${CHIP_BASE} ${
          showAvatars
            ? "bg-sky-950/80 border-sky-500/50 text-sky-200 hover:bg-sky-900/85"
            : CHIP_INACTIVE
        }`}
        title="Cross-fade stars into round avatars when zooming in"
      >
        Avatars
      </button>

      <button
        type="button"
        onClick={() => setPaused((v) => !v)}
        className={`${CHIP_BASE} ${CHIP_INACTIVE}`}
        title={paused ? "Resume force layout" : "Pause force layout"}
      >
        {paused ? "Play" : settled ? "Settled" : "Pause"}
      </button>
    </>
  );

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#090b13] text-slate-100 select-none">
      {/* Full-viewport interactive WebGL + Canvas2D overlay */}
      <div ref={containerRef} className="absolute inset-0">
        <canvas ref={glCanvasRef} className="absolute inset-0 block" />
        <canvas ref={labelCanvasRef} className="absolute inset-0 block touch-none" />
      </div>

      {/* Floating Google-Maps / Iris-Maps style Top Bar (1-row desktop, 2-row mobile) */}
      <div className="pointer-events-none absolute top-0 inset-x-0 z-40 pt-[max(0.65rem,env(safe-area-inset-top))] md:pt-3.5 px-3 md:px-4">
        <div className="flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-2 md:gap-2.5">
          <div className="order-1 flex-1 min-w-0 md:flex-none md:w-[320px] xl:w-[348px] md:shrink-0">
            {headerLeft}
          </div>
          <div className="order-2 md:order-3 shrink-0 flex items-center gap-1.5">
            {headerRight}
          </div>
          <div className="order-3 md:order-2 basis-full md:basis-auto md:flex-1 min-w-0 pointer-events-auto flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
            {controlChips}
          </div>
        </div>
      </div>

      {/* Loading / subgraph building indicator */}
      {(!ready || extracting) && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/55 pointer-events-none">
          <div className="flex items-center gap-2 px-3.5 py-2 rounded-full bg-[#0e1322]/92 border border-slate-700/80 text-xs text-slate-200 shadow-xl backdrop-blur-md">
            <span className="loading loading-spinner loading-xs text-violet-400" />
            <span>{!ready ? "Loading graph…" : "Building subgraph…"}</span>
          </div>
        </div>
      )}

      {/* Empty-graph recovery */}
      {isEmptyGraph && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/75 p-4">
          <div className="max-w-sm rounded-2xl bg-[#0e1322]/95 border border-slate-700/90 p-5 text-center shadow-2xl backdrop-blur-xl flex flex-col items-center gap-3">
            <div className="text-sm font-semibold text-white">
              No follows found for this perspective
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              This user follows 0 known accounts in the loaded snapshot. Switch back to the
              default graph perspective or search for another user above.
            </p>
            {!isDefaultRoot && (
              <button
                type="button"
                onClick={onResetToDefault}
                className="px-4 py-2 rounded-full bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold transition-colors cursor-pointer"
              >
                Reset to default graph
              </button>
            )}
          </div>
        </div>
      )}

      {/* Compact clickable live activity whisper (pinned while hovered; shifts cleanly around overlay panel) */}
      {liveActive && !spotlight && !isEmptyGraph && liveFeed.length > 0 && (
        <div
          onMouseEnter={handleWhisperMouseEnter}
          onMouseLeave={handleWhisperMouseLeave}
          className={`${hideOnMobileSheet} pointer-events-auto absolute bottom-11 left-3 ${desktopLeftShift} z-20 flex-col items-start gap-1 max-w-[calc(100%-5rem)] md:max-w-[min(420px,calc(100%-460px))] transition-[left] duration-200`}
        >
          {liveFeed.map((item, idx) => {
            const cat = LIVE_CATEGORY_META[item.category];
            const rowOpacity = idx === 0 ? "opacity-95" : idx === 1 ? "opacity-82" : "opacity-65";
            return (
              <div
                key={item.id}
                className={`inline-flex items-center gap-1.5 rounded-full bg-[#0c1120]/85 border border-slate-700/75 px-2.5 py-1 text-[11px] text-slate-200 shadow-lg backdrop-blur-md transition-opacity max-w-full hover:opacity-100 hover:border-slate-500/80 ${rowOpacity}`}
              >
                <span
                  className="shrink-0 leading-none font-semibold"
                  style={{ color: cat.color }}
                  title={cat.title}
                >
                  {cat.glyph || "•"}
                </span>
                <button
                  type="button"
                  onClick={() => handleSelectWhisperUser(item.srcPubKey, item.srcIdx)}
                  className="inline-flex items-center gap-1 min-w-0 hover:text-white transition-colors cursor-pointer"
                >
                  <Avatar
                    width={16}
                    pubKey={item.srcPubKey}
                    name={item.srcName}
                    picture={item.srcPicture ?? undefined}
                    showBadge={false}
                    showTooltip={false}
                  />
                  <span
                    className={`truncate max-w-[120px] ${
                      item.srcIsPlaceholder
                        ? "italic font-normal text-slate-400"
                        : "font-medium text-slate-100"
                    }`}
                  >
                    {item.srcName}
                  </span>
                </button>
                {item.dstPubKey && item.dstName && item.dstIdx !== undefined && (
                  <>
                    <span className="text-slate-500 shrink-0">→</span>
                    <button
                      type="button"
                      onClick={() => handleSelectWhisperUser(item.dstPubKey!, item.dstIdx!)}
                      className="inline-flex items-center gap-1 min-w-0 hover:text-white transition-colors cursor-pointer"
                    >
                      <Avatar
                        width={16}
                        pubKey={item.dstPubKey}
                        name={item.dstName}
                        picture={item.dstPicture ?? undefined}
                        showBadge={false}
                        showTooltip={false}
                      />
                      <span
                        className={`truncate max-w-[120px] ${
                          item.dstIsPlaceholder
                            ? "italic font-normal text-slate-400"
                            : "font-medium text-slate-100"
                        }`}
                      >
                        {item.dstName}
                      </span>
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Click-spotlight directed connection summary pill */}
      {spotlight && !isEmptyGraph && (
        <div
          className={`${hideOnMobileSheet} absolute bottom-11 left-3 ${desktopLeftShift} z-20 flex-wrap items-center gap-2.5 rounded-2xl bg-[#0d1220]/92 border border-slate-700/85 px-3 py-2 text-xs shadow-2xl backdrop-blur-xl max-w-[calc(100%-5rem)] transition-[left] duration-200`}
        >
          <Avatar
            width={26}
            pubKey={spotlight.pubKey}
            name={spotlight.name}
            picture={spotlight.picture}
            showBadge={false}
            showTooltip={false}
          />
          <span
            className={`max-w-[150px] truncate ${
              spotlight.isPlaceholder
                ? "italic font-normal text-slate-300"
                : "font-semibold text-white"
            }`}
          >
            {spotlight.name}
          </span>
          <div className="flex items-center gap-2.5 text-[11px] text-slate-300">
            <span
              className="flex items-center gap-1"
              title="Two-way mutual follow (solid line with opposing arrowheads)"
            >
              <span className="font-bold leading-none" style={{ color: EDGE_MUTUAL_CSS }}>
                ↔
              </span>
              {spotlight.mutualCount} mutual
            </span>
            <span
              className="flex items-center gap-1"
              title="One-way outgoing follow (dashed line with arrow out)"
            >
              <span className="font-bold leading-none" style={{ color: EDGE_OUTGOING_CSS }}>
                →
              </span>
              {spotlight.outgoingCount} following
            </span>
            <span
              className="flex items-center gap-1"
              title="One-way incoming follower (dashed line with arrow in)"
            >
              <span className="font-bold leading-none" style={{ color: EDGE_INCOMING_CSS }}>
                ←
              </span>
              {spotlight.incomingCount} followers
            </span>
          </div>
          {spotlight.pubKey !== rootPubKey && (
            <button
              type="button"
              onClick={() => onViewAsUser(spotlight.pubKey)}
              className="px-2.5 py-0.5 rounded-full bg-violet-600/90 hover:bg-violet-500 text-white text-[11px] font-medium cursor-pointer"
            >
              View as
            </button>
          )}
          <button
            type="button"
            onClick={() => rendererRef.current?.clearSpotlight()}
            className="px-1.5 py-0.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] cursor-pointer"
            title="Clear highlight (Esc)"
            aria-label="Clear highlight"
          >
            ✕
          </button>
        </div>
      )}

      {/* Floating Maps-style Bottom-Right Zoom & Fit Controls */}
      <div
        className={`absolute right-3 md:right-4 z-20 flex-col items-center gap-2 transition-[bottom] duration-200 ${
          mobileSheetState === "expanded"
            ? "hidden md:flex md:bottom-11"
            : mobileSheetState === "compact"
              ? "flex bottom-[calc(44dvh+0.75rem)] md:bottom-11"
              : "flex bottom-11"
        }`}
      >
        <div className="flex flex-col rounded-2xl bg-[#0e1322]/90 border border-slate-700/80 shadow-xl backdrop-blur-xl overflow-hidden">
          <button
            type="button"
            onClick={() => rendererRef.current?.zoomBy(0.72)}
            className="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
            aria-label="Zoom in"
            title="Zoom in"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M10.75 4.75a.75.75 0 00-1.5 0v4.5h-4.5a.75.75 0 000 1.5h4.5v4.5a.75.75 0 001.5 0v-4.5h4.5a.75.75 0 000-1.5h-4.5v-4.5z" />
            </svg>
          </button>
          <div className="h-px bg-slate-700/70" />
          <button
            type="button"
            onClick={() => rendererRef.current?.zoomBy(1.38)}
            className="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
            aria-label="Zoom out"
            title="Zoom out"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M4 10a.75.75 0 01.75-.75h10.5a.75.75 0 010 1.5H4.75A.75.75 0 014 10z"
                clipRule="evenodd"
              />
            </svg>
          </button>
        </div>

        <button
          type="button"
          onClick={() => rendererRef.current?.resetCamera()}
          className="w-10 h-10 rounded-full bg-[#0e1322]/90 border border-slate-700/80 shadow-xl backdrop-blur-xl flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
          aria-label="Fit graph to view"
          title="Recenter & fit graph"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
            <path
              fillRule="evenodd"
              d="M10 2a.75.75 0 01.75.75v1.31a6.002 6.002 0 015.19 5.19h1.31a.75.75 0 010 1.5h-1.31a6.002 6.002 0 01-5.19 5.19v1.31a.75.75 0 01-1.5 0v-1.31a6.002 6.002 0 01-5.19-5.19H2.75a.75.75 0 010-1.5h1.31a6.002 6.002 0 015.19-5.19V2.75A.75.75 0 0110 2zm0 3.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zm0 2.5a2 2 0 100 4 2 2 0 000-4z"
              clipRule="evenodd"
            />
          </svg>
        </button>
      </div>

      {/* Compact bottom status + keyboard hint */}
      <div
        className={`${hideOnMobileSheet} pointer-events-none absolute bottom-2.5 left-3 ${desktopLeftShift} right-3 md:right-4 z-10 items-center justify-between gap-2 text-[11px] text-slate-400 transition-[left] duration-200`}
      >
        <div className="bg-[#0c1120]/80 px-2.5 py-1 rounded-full border border-slate-800/80 backdrop-blur-sm truncate">
          {meta.nodeCount.toLocaleString()} stars · {formatCompact(meta.edgeCount)} links
          {colorMode === "clusters" && clusterCount > 1 ? ` · ${clusterCount} clusters` : ""}
          {liveActive && liveStats
            ? `${liveStats.connectedRelays > 0 ? ` · ${liveStats.connectedRelays} relays` : ""}${
                liveStats.peerCount > 0 ? ` · ${liveStats.peerCount} P2P` : ""
              }${liveStats.totalMatched > 0 ? ` · ${liveStats.totalMatched} live` : ""}`
            : ""}
          {fps > 0 ? ` · ${fps} fps` : ""}
        </div>
        <div className="hidden lg:block bg-[#0c1120]/80 px-2.5 py-1 rounded-full border border-slate-800/80 backdrop-blur-sm shrink-0">
          {spotlight
            ? "Click again to zoom · Esc to clear"
            : hasSelection
              ? "Click again for links · Esc to clear"
              : is3D
                ? "Scroll fly · Drag look · WASD/QE fly · Shift boost"
                : "Click select · 2nd links · 3rd zoom · WASD pan"}
        </div>
      </div>
    </div>
  );
};

export default NetworkGraph;
