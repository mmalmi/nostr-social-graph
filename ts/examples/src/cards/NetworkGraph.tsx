import React, { useEffect, useRef, useState, useCallback } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphDirection, VisualGraphPayload } from "../worker/protocol";
import type { LayoutWorkerOut } from "../graph/layoutWorker";
import { Avatar } from "../ui/Avatar";
import { colorForClusterCss } from "../graph/palette";
import {
  DISTANCE_PALETTE_CSS,
  EDGE_INCOMING_CSS,
  EDGE_MUTUAL_CSS,
  EDGE_OUTGOING_CSS,
  NetworkGraphRenderer,
  type GraphColorMode,
  type SpotlightSummary,
} from "../graph/webglRenderer";

interface NetworkGraphProps {
  rootPubKey: string;
  selectedPubKey: string;
  graphVersion: number;
  ready: boolean;
  fillHeight?: boolean;
  onSelectUser: (pubKey: string) => void;
  onViewAsUser: (pubKey: string) => void;
}

const NODE_LIMIT_OPTIONS = [500, 1000, 3000, 5000, 8000, 15000] as const;

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

const NetworkGraph: React.FC<NetworkGraphProps> = ({
  rootPubKey,
  selectedPubKey,
  graphVersion,
  ready,
  fillHeight = false,
  onSelectUser,
  onViewAsUser,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<NetworkGraphRenderer | null>(null);
  const layoutWorkerRef = useRef<Worker | null>(null);
  const graphDataRef = useRef<VisualGraphPayload | null>(null);
  const runIdRef = useRef(0);
  const lastGraphClickPubKeyRef = useRef<string | null>(null);
  const prevSyncedPubKeyRef = useRef<string>(selectedPubKey);

  const [fullscreen, setFullscreen] = useState(false);
  const [showDistance, setShowDistance] = useState(2);
  const [nodeLimit, setNodeLimit] = useState<number>(5000);
  const [direction, setDirection] = useState<GraphDirection>("outbound");
  const [colorMode, setColorMode] = useState<GraphColorMode>("clusters");
  const [showAvatars, setShowAvatars] = useState(true);
  const [is3D, setIs3D] = useState(true);
  const [showParticles, setShowParticles] = useState(true);
  const [paused, setPaused] = useState(false);
  const [settled, setSettled] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [fps, setFps] = useState(0);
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

  const [hoverInfo, setHoverInfo] = useState<{
    index: number;
    x: number;
    y: number;
    pubKey: string;
    name: string;
    nip05: string;
    picture?: string;
    distance: number;
    clusterId: number;
    clusterLabel: string;
    followers: number;
    following: number;
    mutuals: number;
  } | null>(null);

  const onSelectRef = useRef(onSelectUser);
  const onViewAsRef = useRef(onViewAsUser);
  onSelectRef.current = onSelectUser;
  onViewAsRef.current = onViewAsUser;

  // Mount WebGL renderer & layout worker once
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const labelCanvas = labelCanvasRef.current;
    if (!glCanvas || !labelCanvas) return;

    const renderer = new NetworkGraphRenderer(glCanvas, labelCanvas, {
      onHoverNode: (index, x, y, clusterId, clusterLabel) => {
        const d = graphDataRef.current;
        if (index < 0 || !d) {
          setHoverInfo(null);
          return;
        }
        setHoverInfo({
          index,
          x,
          y,
          pubKey: d.pubKeys[index],
          name: d.names[index] || `${d.pubKeys[index].slice(0, 10)}…`,
          nip05: d.nip05s[index] || "",
          picture: d.pictures[index],
          distance: d.distances[index],
          clusterId,
          clusterLabel,
          followers: d.followerCounts[index],
          following: d.followingCounts[index],
          mutuals: d.mutualFriendCounts[index],
        });
      },
      onClickNode: (index) => {
        const d = graphDataRef.current;
        if (d && d.pubKeys[index]) {
          lastGraphClickPubKeyRef.current = d.pubKeys[index];
          onSelectRef.current(d.pubKeys[index]);
        }
      },
      onDoubleClickNode: (index) => {
        const d = graphDataRef.current;
        if (d && d.pubKeys[index]) {
          onViewAsRef.current(d.pubKeys[index]);
        }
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
      } else if (fullscreen) {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [fullscreen, spotlight]);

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

  useEffect(() => {
    rendererRef.current?.setShowParticles(showParticles);
  }, [showParticles]);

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
    setHoverInfo(null);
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
        rendererRef.current?.setGraph(payload);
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

  const cycleDirection = useCallback(() => {
    setDirection((prev) =>
      prev === "outbound" ? "mutual" : prev === "mutual" ? "all" : "outbound"
    );
  }, []);

  const directionLabel =
    direction === "outbound" ? "Follows" : direction === "mutual" ? "Mutual" : "All links";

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
            onChange={(e) => setNodeLimit(Number(e.target.value))}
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
            title="Show round 2D avatars on zoom, hover, and selection"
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
            title="Toggle 3D / 2D view"
          >
            {is3D ? "3D" : "2D"}
          </button>

          <button
            type="button"
            onClick={() => setShowParticles((v) => !v)}
            className={`px-2 py-1 rounded-md border ${
              showParticles
                ? "bg-cyan-600/25 border-cyan-500/50 text-cyan-200"
                : "bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700"
            }`}
            title="Toggle directional flow particles"
          >
            Flow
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

        {/* Calm floating hover tooltip */}
        {hoverInfo && (
          <div
            className="pointer-events-none absolute z-20 max-w-xs rounded-xl bg-slate-950/92 border border-slate-700/90 px-3 py-2 shadow-xl text-xs backdrop-blur-sm"
            style={{
              left: Math.min(
                (containerRef.current?.clientWidth ?? 400) - 240,
                Math.max(10, hoverInfo.x + 16)
              ),
              top: Math.max(10, hoverInfo.y - 14),
            }}
          >
            <div className="flex items-center gap-2">
              <Avatar
                width={32}
                pubKey={hoverInfo.pubKey}
                name={hoverInfo.name}
                picture={hoverInfo.picture}
                showBadge={false}
                showTooltip={false}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 font-semibold text-white">
                  <span className="truncate">{hoverInfo.name}</span>
                  <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 shrink-0">
                    {hoverInfo.distance === 0 ? "Origin" : `${hoverInfo.distance}°`}
                  </span>
                </div>
                {hoverInfo.nip05 && (
                  <div className="text-slate-400 truncate text-[11px]">{hoverInfo.nip05}</div>
                )}
              </div>
            </div>
            {colorMode === "clusters" && hoverInfo.clusterLabel && (
              <div className="flex items-center gap-1.5 mt-1.5 text-[11px] text-slate-300">
                <span
                  className="inline-block w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: colorForClusterCss(hoverInfo.clusterId) }}
                />
                <span className="truncate">{hoverInfo.clusterLabel}</span>
              </div>
            )}
            <div className="flex items-center gap-3 mt-1.5 text-slate-300">
              <span>{hoverInfo.followers.toLocaleString()} followers</span>
              <span>{hoverInfo.following.toLocaleString()} following</span>
            </div>
            {hoverInfo.mutuals > 0 && (
              <div className="text-cyan-300 mt-0.5">
                Followed by {hoverInfo.mutuals.toLocaleString()} of your follows
              </div>
            )}
            <div className="text-[10px] text-slate-500 mt-1">
              Click to highlight links · Double-click to view as
            </div>
          </div>
        )}

        {/* Click-spotlight directed connection summary pill */}
        {spotlight && (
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
              <span className="flex items-center gap-1">
                <span
                  className="inline-block w-2 h-2 rounded-full"
                  style={{ backgroundColor: EDGE_MUTUAL_CSS }}
                />
                {spotlight.mutualCount} mutual
              </span>
              <span className="flex items-center gap-1">
                <span
                  className="inline-block w-2 h-2 rounded-full"
                  style={{ backgroundColor: EDGE_OUTGOING_CSS }}
                />
                {spotlight.outgoingCount} following
              </span>
              <span className="flex items-center gap-1">
                <span
                  className="inline-block w-2 h-2 rounded-full"
                  style={{ backgroundColor: EDGE_INCOMING_CSS }}
                />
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
            {meta.nodeCount.toLocaleString()} nodes · {meta.edgeCount.toLocaleString()} links
            {colorMode === "clusters" && clusterCount > 1 ? ` · ${clusterCount} clusters` : ""}
            {fps > 0 ? ` · ${fps} fps` : ""}
          </div>
          <div className="hidden md:block bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800/80 shrink-0">
            {spotlight
              ? "Click empty space or Esc to clear highlight"
              : `Drag to ${is3D ? "orbit" : "pan"} · Scroll to zoom into avatars · Click node to highlight`}
          </div>
        </div>
      </div>
    </div>
  );
};

export default NetworkGraph;
