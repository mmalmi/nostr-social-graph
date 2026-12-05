import React, { useEffect, useRef, useState, useCallback } from "react";
import { graphClient } from "../worker/graphClient";
import type { GraphDirection, VisualGraphPayload } from "../worker/protocol";
import type { LayoutWorkerOut } from "../graph/layoutWorker";
import { DISTANCE_PALETTE_CSS, NetworkGraphRenderer } from "../graph/webglRenderer";

interface NetworkGraphProps {
  rootPubKey: string;
  selectedPubKey: string;
  graphVersion: number;
  ready: boolean;
  onSelectUser: (pubKey: string) => void;
  onViewAsUser: (pubKey: string) => void;
}

const NODE_LIMIT_OPTIONS = [250, 500, 1000, 3000, 8000, 15000] as const;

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

  const [fullscreen, setFullscreen] = useState(false);
  const [showDistance, setShowDistance] = useState(2);
  const [nodeLimit, setNodeLimit] = useState<number>(1000);
  const [direction, setDirection] = useState<GraphDirection>("outbound");
  const [is3D, setIs3D] = useState(true);
  const [showParticles, setShowParticles] = useState(true);
  const [paused, setPaused] = useState(false);
  const [settled, setSettled] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [fps, setFps] = useState(0);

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
    distance: number;
    followers: number;
    following: number;
    mutuals: number;
  } | null>(null);

  // Refs for latest callbacks inside renderer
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
      onHoverNode: (index, x, y) => {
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
          distance: d.distances[index],
          followers: d.followerCounts[index],
          following: d.followingCounts[index],
          mutuals: d.mutualFriendCounts[index],
        });
      },
      onClickNode: (index) => {
        const d = graphDataRef.current;
        if (d && d.pubKeys[index]) {
          onSelectRef.current(d.pubKeys[index]);
        }
      },
      onDoubleClickNode: (index) => {
        const d = graphDataRef.current;
        if (d && d.pubKeys[index]) {
          onViewAsRef.current(d.pubKeys[index]);
        }
      },
      onFps: (val) => setFps(val),
    });
    rendererRef.current = renderer;

    const layoutWorker = new Worker(new URL("../graph/layoutWorker.ts", import.meta.url), {
      type: "module",
    });
    layoutWorker.onmessage = (event: MessageEvent<LayoutWorkerOut>) => {
      const msg = event.data;
      if (msg.type === "positions" && msg.runId === runIdRef.current) {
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

  // Resize when fullscreen changes + Escape key handler
  useEffect(() => {
    const id = requestAnimationFrame(() => rendererRef.current?.resize());
    if (!fullscreen) return () => cancelAnimationFrame(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [fullscreen]);

  // Keep renderer highlight in sync with selected user
  useEffect(() => {
    rendererRef.current?.setSelectedPubKey(selectedPubKey);
  }, [selectedPubKey]);

  useEffect(() => {
    rendererRef.current?.setMode(is3D);
    layoutWorkerRef.current?.postMessage({ type: "setMode", is3D });
  }, [is3D]);

  useEffect(() => {
    rendererRef.current?.setShowParticles(showParticles);
  }, [showParticles]);

  useEffect(() => {
    layoutWorkerRef.current?.postMessage({ type: "setPaused", paused });
  }, [paused]);

  // Extract visual subgraph from graphWorker and start Barnes-Hut layout in layoutWorker
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const myRunId = ++runIdRef.current;
    setExtracting(true);
    setSettled(false);
    setHoverInfo(null);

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

        // Clone TypedArrays sent to layoutWorker so renderer retains its copy cleanly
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
          : "flex flex-col rounded-2xl overflow-hidden bg-[#090b13] text-slate-100 border border-base-300/60 shadow-lg"
      }
    >
      {/* Top control bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[#0d111d]/95 border-b border-slate-800/80 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="uppercase tracking-wider font-bold text-slate-400">
            Network Graph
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
                  <span className="opacity-75">({formatCompact(count)})</span>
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

      {/* WebGL + Label overlay viewport */}
      <div
        ref={containerRef}
        className={`relative w-full select-none ${
          fullscreen ? "flex-1 min-h-0" : "h-[420px] sm:h-[500px]"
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

        {/* Floating hover tooltip */}
        {hoverInfo && (
          <div
            className="pointer-events-none absolute z-20 max-w-xs rounded-xl bg-slate-950/92 border border-slate-700/90 px-3 py-2 shadow-xl text-xs backdrop-blur-sm"
            style={{
              left: Math.min(
                (containerRef.current?.clientWidth ?? 400) - 220,
                Math.max(10, hoverInfo.x + 14)
              ),
              top: Math.max(10, hoverInfo.y - 12),
            }}
          >
            <div className="flex items-center gap-1.5 font-semibold text-white">
              <span
                className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                style={{
                  backgroundColor: DISTANCE_PALETTE_CSS[Math.min(hoverInfo.distance, 5)],
                }}
              />
              <span className="truncate">{hoverInfo.name}</span>
              <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                {hoverInfo.distance === 0 ? "Origin" : `${hoverInfo.distance}°`}
              </span>
            </div>
            {hoverInfo.nip05 && (
              <div className="text-slate-400 truncate mt-0.5">{hoverInfo.nip05}</div>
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
              Click to inspect · Double-click to view as
            </div>
          </div>
        )}

        {/* Compact bottom legend + metrics */}
        <div className="pointer-events-none absolute bottom-2 left-3 right-3 flex items-center justify-between text-[11px] text-slate-400">
          <div className="bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800/80">
            {meta.nodeCount.toLocaleString()} nodes · {meta.edgeCount.toLocaleString()} links
            {fps > 0 ? ` · ${fps} fps` : ""}
          </div>
          <div className="hidden sm:block bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800/80">
            Drag to {is3D ? "orbit" : "pan"} · Scroll to zoom · Click node to inspect
          </div>
        </div>
      </div>
    </div>
  );
};

export default NetworkGraph;
