import React, { useEffect, useRef, useState, useCallback } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphDirection, VisualGraphPayload } from "../worker/protocol";
import type { LayoutWorkerOut } from "../graph/layoutWorker";
import { Avatar } from "../ui/Avatar";
import { formatDisplayName } from "../utils/coolName";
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
  srcPicture: string | null;
  dstIdx?: number;
  dstPubKey?: string;
  dstName?: string;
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

interface NetworkGraphProps {
  rootPubKey: string;
  selectedPubKey: string;
  isDefaultRoot: boolean;
  graphVersion: number;
  ready: boolean;
  fillHeight?: boolean;
  onSelectUser: (pubKey: string) => void;
  onViewAsUser: (pubKey: string) => void;
  onResetToDefault: () => void;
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

const NetworkGraph: React.FC<NetworkGraphProps> = ({
  rootPubKey,
  selectedPubKey,
  isDefaultRoot,
  graphVersion,
  ready,
  fillHeight = false,
  onSelectUser,
  onViewAsUser,
  onResetToDefault,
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

  const [fullscreen, setFullscreen] = useState(false);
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

  // Resize on fullscreen change + Escape clears spotlight first, then exits fullscreen
  useEffect(() => {
    const id = requestAnimationFrame(() => rendererRef.current?.resize());
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (spotlight) {
        rendererRef.current?.clearSpotlight();
      } else if (hasSelection) {
        rendererRef.current?.clearSelection();
      } else if (fullscreen) {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [fullscreen, spotlight, hasSelection]);

  // Sync external active-user selection (clicks on Explore / ProfileCard / SearchBox) into graph
  useEffect(() => {
    const prev = prevSyncedPubKeyRef.current;
    prevSyncedPubKeyRef.current = selectedPubKey;
    if (!selectedPubKey || selectedPubKey === prev) return;

    if (lastGraphClickPubKeyRef.current === selectedPubKey) {
      lastGraphClickPubKeyRef.current = null;
      return;
    }

    if (selectedPubKey === rootPubKey) {
      rendererRef.current?.clearSpotlight();
      rendererRef.current?.resetCamera();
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

  // Auto-expire old live whisper items so the corner stays completely empty when quiet
  useEffect(() => {
    if (liveFeed.length === 0) return;
    const timer = setInterval(() => {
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
      const d = graphDataRef.current;
      if (!d || !d.pubKeys[srcIdx]) return;
      const srcPubKey = d.pubKeys[srcIdx];
      const srcName = formatDisplayName(d.names[srcIdx], srcPubKey, d.nip05s[srcIdx]);
      const srcPicture = d.pictures[srcIdx] ?? null;
      const hasDst = dstIdx !== undefined && Boolean(d.pubKeys[dstIdx]);
      const dstPubKey = hasDst ? d.pubKeys[dstIdx!] : undefined;
      const dstName = hasDst
        ? formatDisplayName(d.names[dstIdx!], dstPubKey!, d.nip05s[dstIdx!])
        : undefined;
      const dstPicture = hasDst ? (d.pictures[dstIdx!] ?? null) : undefined;
      const now = Date.now();
      const id = ++liveFeedSeqRef.current;

      setLiveFeed((prev) => {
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
            srcName,
            srcPicture,
            dstIdx: hasDst ? dstIdx : undefined,
            dstPubKey,
            dstName,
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
              const meta = LIVE_CATEGORY_META[category];
              rendererRef.current?.triggerTwinkle(
                nodeIdx,
                LIVE_CATEGORY_RGB[category],
                fromP2P ? 1.25 : 1.0,
                meta.glyph
              );
              pushWhisper(nodeIdx, category);
            },
            onMention: (srcIdx, dstIdx, category) => {
              const meta = LIVE_CATEGORY_META[category];
              rendererRef.current?.triggerMention(
                srcIdx,
                dstIdx,
                LIVE_CATEGORY_RGB[category],
                meta.glyph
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
        focusPubKey: selectedPubKey,
      })
      .then((payload) => {
        if (cancelled || myRunId !== runIdRef.current) return;
        const extractMs = +(performance.now() - t0).toFixed(1);
        graphDataRef.current = payload;
        rendererRef.current?.clearLiveEffects();
        rendererRef.current?.setGraph(payload);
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
      // Automatically expand hop degree when user requests more nodes than current degree holds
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

  const directionLabel =
    direction === "outbound" ? "Follows" : direction === "mutual" ? "Mutual" : "All links";

  const isEmptyGraph = ready && !extracting && meta.nodeCount <= 1;

  return (
    <div
      className={
        fullscreen
          ? "fixed inset-0 z-50 flex flex-col bg-[#090b13] text-slate-100"
          : `flex flex-col rounded-2xl overflow-hidden bg-[#090b13] text-slate-100 border border-base-300/60 shadow-lg ${
              fillHeight ? "h-[460px] sm:h-[520px] lg:h-[calc(100vh-112px)] lg:min-h-[580px]" : ""
            }`
      }
    >
      {/* Top control bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[#0d111d]/95 border-b border-slate-800/80 text-xs shrink-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="uppercase tracking-wider font-bold text-slate-400 mr-1">
            Graph
          </span>
          <div className="flex items-center gap-1" title="Degrees of separation">
            {meta.userCountByDistance.map((count, d) => {
              if (d === 0 || count <= 0 || d > 4) return null;
              const active = showDistance === d;
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => setShowDistance(d)}
                  className={`px-2 py-1 rounded-md font-medium transition-colors flex items-center gap-1 ${
                    active
                      ? "bg-violet-600 text-white"
                      : "bg-slate-800/90 text-slate-300 hover:bg-slate-700"
                  }`}
                >
                  <span
                    className="inline-block w-2 h-2 rounded-full"
                    style={{ backgroundColor: DISTANCE_PALETTE_CSS[Math.min(d, 5)] }}
                  />
                  <span>{d}°</span>
                  <span className="opacity-75 hidden sm:inline">({formatCompact(count)})</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <select
            aria-label="Node render limit"
            value={nodeLimit}
            onChange={(e) => handleNodeLimitChange(Number(e.target.value))}
            className="bg-slate-800 text-slate-200 rounded-md px-2 py-1 border border-slate-700 focus:outline-none focus:border-violet-500"
          >
            {NODE_LIMIT_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {formatCompact(opt)} nodes
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={cycleDirection}
            className="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
            title="Cycle edge type: Follows / Mutual / All links"
          >
            {directionLabel}
          </button>

          <button
            type="button"
            onClick={() => setColorMode((m) => (m === "clusters" ? "distance" : "clusters"))}
            className={`px-2 py-1 rounded-md border ${
              colorMode === "clusters"
                ? "bg-emerald-600/25 border-emerald-500/50 text-emerald-200"
                : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
            }`}
            title="Toggle color mode: Community clusters vs Follow distance"
          >
            {colorMode === "clusters" ? "Clusters" : "Distance"}
          </button>

          <button
            type="button"
            onClick={() => setShowAvatars((v) => !v)}
            className={`px-2 py-1 rounded-md border ${
              showAvatars
                ? "bg-sky-600/25 border-sky-500/50 text-sky-200"
                : "bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700"
            }`}
            title="Show round 2D avatars on zoom and selection"
          >
            Avatars
          </button>

          <button
            type="button"
            onClick={() => setIs3D((v) => !v)}
            className={`px-2 py-1 rounded-md border ${
              is3D
                ? "bg-violet-600/30 border-violet-500/60 text-violet-200"
                : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
            }`}
            title={
              is3D
                ? "Switch to 2D map view (pan & zoom to cursor)"
                : "Switch to 3D free-fly view (scroll to fly through graph, drag to look, WASD/QE to fly)"
            }
          >
            {is3D ? "3D" : "2D"}
          </button>

          <button
            type="button"
            onClick={cycleLiveMode}
            className={`px-2 py-1 rounded-md border flex items-center gap-1.5 ${
              liveMode === "p2p"
                ? "bg-violet-600/25 border-violet-500/55 text-violet-200"
                : liveActive
                  ? "bg-cyan-600/25 border-cyan-500/50 text-cyan-200"
                  : "bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700"
            }`}
            title="Live Nostr activity via nostr-pubsub (click to cycle: Live social → All relay events → P2P only → Off). Comets = #p mentions, star twinkles = standalone events. Cyan: notes · Gold: zaps · Rose: reactions · Emerald: reposts."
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
            onClick={() => setPaused((v) => !v)}
            className="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
            title={paused ? "Resume simulation" : "Pause simulation"}
          >
            {paused ? "Play" : settled ? "Settled" : "Pause"}
          </button>

          <button
            type="button"
            onClick={() => rendererRef.current?.resetCamera()}
            className="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
            title="Reset camera view"
          >
            Fit
          </button>

          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            className="px-2.5 py-1 rounded-md bg-violet-600 hover:bg-violet-500 text-white font-medium"
            title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen graph"}
          >
            {fullscreen ? "Close" : "Fullscreen"}
          </button>
        </div>
      </div>

      {/* WebGL + Overlay viewport */}
      <div
        ref={containerRef}
        className={`relative w-full select-none ${
          fullscreen || fillHeight ? "flex-1 min-h-0" : "h-[440px] sm:h-[520px]"
        }`}
      >
        <canvas ref={glCanvasRef} className="absolute inset-0 block" />
        <canvas ref={labelCanvasRef} className="absolute inset-0 block touch-none" />

        {(!ready || extracting) && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#090b13]/65 pointer-events-none">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900/90 border border-slate-700 text-xs text-slate-300">
              <span className="loading loading-spinner loading-xs text-violet-400" />
              <span>{!ready ? "Loading graph…" : "Building subgraph…"}</span>
            </div>
          </div>
        )}

        {/* Helpful empty-graph recovery when current perspective root has 0 known follows */}
        {isEmptyGraph && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/75 p-4">
            <div className="max-w-sm rounded-2xl bg-slate-900/95 border border-slate-700/90 p-5 text-center shadow-2xl flex flex-col items-center gap-3">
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
                  className="px-4 py-2 rounded-full bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold transition-colors"
                >
                  Reset to default graph
                </button>
              )}
            </div>
          </div>
        )}

        {/* Compact clickable live activity whisper (auto-hides when spotlight connections pill is open) */}
        {liveActive && !spotlight && !isEmptyGraph && liveFeed.length > 0 && (
          <div className="pointer-events-none absolute bottom-10 left-3 z-20 flex flex-col items-start gap-1 max-w-[calc(100%-24px)]">
            {liveFeed.map((item, idx) => {
              const cat = LIVE_CATEGORY_META[item.category];
              const rowOpacity = idx === 0 ? "opacity-95" : idx === 1 ? "opacity-80" : "opacity-60";
              return (
                <div
                  key={item.id}
                  className={`pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-slate-950/78 border border-slate-800/80 px-2 py-0.5 text-[11px] text-slate-300 shadow-sm backdrop-blur-sm transition-opacity max-w-full ${rowOpacity}`}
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
                    <span className="truncate max-w-[115px] font-medium">{item.srcName}</span>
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
                        <span className="truncate max-w-[115px] font-medium">{item.dstName}</span>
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
          <div className="absolute bottom-10 left-3 z-20 flex flex-wrap items-center gap-2.5 rounded-xl bg-slate-950/92 border border-slate-700/90 px-3 py-2 text-xs shadow-xl backdrop-blur-sm max-w-[calc(100%-24px)]">
            <Avatar
              width={26}
              pubKey={spotlight.pubKey}
              name={spotlight.name}
              picture={spotlight.picture}
              showBadge={false}
              showTooltip={false}
            />
            <span className="font-semibold text-white max-w-[140px] truncate">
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
                className="px-2 py-0.5 rounded-md bg-violet-600/85 hover:bg-violet-500 text-white text-[11px] font-medium"
              >
                View as
              </button>
            )}
            <button
              type="button"
              onClick={() => rendererRef.current?.clearSpotlight()}
              className="px-1.5 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px]"
              title="Clear highlight (Esc)"
              aria-label="Clear highlight"
            >
              ✕
            </button>
          </div>
        )}

        {/* Compact bottom status + hint */}
        <div className="pointer-events-none absolute bottom-2 left-3 right-3 flex items-center justify-between gap-2 text-[11px] text-slate-400">
          <div className="bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800/80 truncate">
            {meta.nodeCount.toLocaleString()} nodes · {formatCompact(meta.edgeCount)} links
            {colorMode === "clusters" && clusterCount > 1 ? ` · ${clusterCount} clusters` : ""}
            {liveActive && liveStats
              ? `${liveStats.connectedRelays > 0 ? ` · ${liveStats.connectedRelays} relays` : ""}${
                  liveStats.peerCount > 0 ? ` · ${liveStats.peerCount} P2P` : ""
                }${liveStats.totalMatched > 0 ? ` · ${liveStats.totalMatched} live` : ""}`
              : ""}
            {fps > 0 ? ` · ${fps} fps` : ""}
          </div>
          <div className="hidden lg:block bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800/80 shrink-0">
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
    </div>
  );
};

export default NetworkGraph;
