import React, { useEffect, useRef, useState, useCallback } from "react";
import type { NostrEvent } from "nostr-pubsub";
import { graphClient } from "../worker/graphClient";
import type { GraphDirection, NostrListEvent, VisualGraphPayload } from "../worker/protocol";
import type { LayoutWorkerOut } from "../graph/layoutWorker";
import { Avatar } from "../ui/Avatar";
import { Badge } from "../ui/Badge";
import { CustomEmoji } from "../ui/CustomEmoji";
import { GlassCheckboxChip, GlassSelect } from "../ui/GlassControls";
import { TouchFlightControls } from "../ui/TouchFlightControls";
import { UserName } from "../ui/UserName";
import { useHorizontalWheelScroll } from "../hooks/useInfiniteScroll";
import { hasRealDisplayName } from "../utils/coolName";
import { subscribeHoveredGraphUser } from "../utils/hoverHighlight";
import { requestMissingProfiles } from "../utils/liveNostr";
import { LiveWhisperThrottle } from "../utils/liveWhisperThrottle";
import { settingsStore, useAppSettings } from "../utils/settings";
import { formatZapAmount, useExchangeRates } from "../utils/exchangeRates";
import {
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
  LiveEventIcon,
  LiveEventPreview,
  LiveNostrActivityStream,
  LiveStreamMode,
} from "../utils/liveActivityStream";

interface LiveWhisperItem {
  id: number;
  ts: number;
  category: LiveEventCategory;
  preview?: LiveEventPreview;
  srcIdx: number;
  srcPubKey: string;
  srcName: string;
  srcNip05?: string;
  srcPicture: string | null;
  srcDistance: number;
  srcMutual: number;
  dstIdx?: number;
  dstPubKey?: string;
  dstName?: string;
  dstNip05?: string;
  dstPicture?: string | null;
  dstDistance?: number;
  dstMutual?: number;
  actionLabel?: string;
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

const WhisperEventIcon: React.FC<{
  category: LiveEventCategory;
  preview?: LiveEventPreview;
}> = ({ category, preview }) => {
  const cat = LIVE_CATEGORY_META[category];
  const icon: LiveEventIcon =
    preview?.icon ??
    (category === "zap"
      ? "zap"
      : category === "reaction"
        ? "reaction"
        : category === "repost"
          ? "repost"
          : category === "note"
            ? "note"
            : "other");

  if (icon === "reaction" && preview?.reactionShortcode && preview?.reactionEmojiUrl) {
    return (
      <CustomEmoji
        shortcode={preview.reactionShortcode}
        url={preview.reactionEmojiUrl}
        size={14}
      />
    );
  }

  if (icon === "reaction" && preview?.reactionEmoji) {
    return (
      <span
        className="shrink-0 leading-none text-[11px] max-w-[3.5rem] truncate"
        title={preview.reactionEmoji}
      >
        {preview.reactionEmoji}
      </span>
    );
  }

  const cls = "w-3 h-3 shrink-0";
  switch (icon) {
    case "zap":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path d="M11.983 1.907a.75.75 0 00-1.292-.657l-8.5 9.5A.75.75 0 002.75 12h6.572l-1.305 6.093a.75.75 0 001.292.657l8.5-9.5A.75.75 0 0017.25 8h-6.572l1.305-6.093z" />
        </svg>
      );
    case "reaction":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path d="M9.653 16.915l-.005-.003-.019-.01a20.759 20.759 0 01-1.162-.682 22.045 22.045 0 01-2.582-1.9C4.045 12.733 2 10.352 2 7.5a4.5 4.5 0 018-2.828A4.5 4.5 0 0118 7.5c0 2.852-2.044 5.233-3.885 6.82a22.049 22.049 0 01-3.744 2.582l-.019.01-.005.003h-.002a.739.739 0 01-.69.001l-.002-.001z" />
        </svg>
      );
    case "repost":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M15.312 11.424a5.5 5.5 0 01-9.201 2.466l-.312-.311h2.433a.75.75 0 000-1.5H3.989a.75.75 0 00-.75.75v4.242a.75.75 0 001.5 0v-2.43l.31.31a7 7 0 0011.712-3.138.75.75 0 00-1.449-.39zm1.23-3.723a.75.75 0 00.219-.53V2.929a.75.75 0 00-1.5 0V5.36l-.31-.31A7 7 0 003.239 8.188a.75.75 0 101.448.389A5.5 5.5 0 0113.89 6.11l.311.31h-2.432a.75.75 0 000 1.5h4.243a.75.75 0 00.53-.219z"
            clipRule="evenodd"
          />
        </svg>
      );
    case "photo":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M1 5.25A2.25 2.25 0 013.25 3h13.5A2.25 2.25 0 0119 5.25v9.5A2.25 2.25 0 0116.75 17H3.25A2.25 2.25 0 011 14.75v-9.5zm1.5 5.81v3.69c0 .414.336.75.75.75h13.5a.75.75 0 00.75-.75v-2.69l-2.22-2.219a.75.75 0 00-1.06 0l-1.91 1.909.47.47a.75.75 0 11-1.06 1.06L6.53 8.091a.75.75 0 00-1.06 0l-2.97 2.97zM12 7a1 1 0 11-2 0 1 1 0 012 0z"
            clipRule="evenodd"
          />
        </svg>
      );
    case "video":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path d="M3.25 4A2.25 2.25 0 001 6.25v7.5A2.25 2.25 0 003.25 16h7.5A2.25 2.25 0 0013 13.75v-7.5A2.25 2.25 0 0010.75 4h-7.5zM19 4.75a.75.75 0 00-1.28-.53l-3 3a.75.75 0 00-.22.53v4.5c0 .199.079.39.22.53l3 3a.75.75 0 001.28-.53V4.75z" />
        </svg>
      );
    case "article":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: "#7dd3fc" }} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M4.5 2A1.5 1.5 0 003 3.5v13A1.5 1.5 0 004.5 18h11a1.5 1.5 0 001.5-1.5V7.621a1.5 1.5 0 00-.44-1.06l-4.12-4.122A1.5 1.5 0 0011.378 2H4.5zm2.25 8.5a.75.75 0 000 1.5h6.5a.75.75 0 000-1.5h-6.5zm0 3a.75.75 0 000 1.5h6.5a.75.75 0 000-1.5h-6.5z"
            clipRule="evenodd"
          />
        </svg>
      );
    case "listing":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: "#fbbf24" }} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M5.5 3A2.5 2.5 0 003 5.5v2.879a2.5 2.5 0 00.732 1.767l6.5 6.5a2.5 2.5 0 003.536 0l2.878-2.878a2.5 2.5 0 000-3.536l-6.5-6.5A2.5 2.5 0 008.38 3H5.5zM6 7a1 1 0 100-2 1 1 0 000 2z"
            clipRule="evenodd"
          />
        </svg>
      );
    case "follow":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: "#a78bfa" }} aria-hidden="true">
          <path d="M11 5a3 3 0 11-6 0 3 3 0 016 0zM2.615 16.428a1.224 1.224 0 01-.569-1.175 6.002 6.002 0 0111.908 0c.058.467-.172.92-.57 1.174A9.953 9.953 0 018 18a9.953 9.953 0 01-5.385-1.572zM16.25 5.75a.75.75 0 00-1.5 0v2h-2a.75.75 0 000 1.5h2v2a.75.75 0 001.5 0v-2h2a.75.75 0 000-1.5h-2v-2z" />
        </svg>
      );
    case "unfollow":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: "#fb7185" }} aria-hidden="true">
          <path d="M11 5a3 3 0 11-6 0 3 3 0 016 0zM2.046 15.253c-.058.468.172.92.57 1.175A9.953 9.953 0 008 18c1.982 0 3.83-.578 5.384-1.573.398-.254.628-.707.57-1.175a6.001 6.001 0 00-11.908 0zM12.75 7.75a.75.75 0 000 1.5h5.5a.75.75 0 000-1.5h-5.5z" />
        </svg>
      );
    case "mute":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: "#fb7185" }} aria-hidden="true">
          <path d="M10.047 3.062a.75.75 0 01.453.688v12.5a.75.75 0 01-1.264.546L5.203 13H2.667a.75.75 0 01-.7-.48A6.985 6.985 0 011.5 10c0-.887.165-1.737.468-2.52a.75.75 0 01.7-.48h2.535l4.033-3.796a.75.75 0 01.811-.142zM13.78 7.22a.75.75 0 10-1.06 1.06L14.44 10l-1.72 1.72a.75.75 0 101.06 1.06l1.72-1.72 1.72 1.72a.75.75 0 101.06-1.06L16.56 10l1.72-1.72a.75.75 0 10-1.06-1.06L15.5 8.94l-1.72-1.72z" />
        </svg>
      );
    case "note":
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M10 2c-4.418 0-8 3.134-8 7 0 1.76.743 3.37 1.97 4.6a7.54 7.54 0 01-1.368 2.495.75.75 0 00.562 1.242 9.96 9.96 0 004.265-1.084A9.2 9.2 0 0010 16c4.418 0 8-3.134 8-7s-3.582-7-8-7z"
            clipRule="evenodd"
          />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 20 20" fill="currentColor" className={cls} style={{ color: cat.color }} aria-hidden="true">
          <path d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z" />
        </svg>
      );
  }
};

const LIVE_WHISPER_DEDUP_MS = 4_000;
const LIVE_WHISPER_MAX = 60;
const LIVE_WHISPER_SCROLLED_MAX = 160;

export type MobileSheetState = "closed" | "compact" | "expanded";

interface NetworkGraphProps {
  rootPubKey: string;
  selectedPubKey: string;
  centerRequest?: { pubKey: string; seq: number } | null;
  isDefaultRoot: boolean;
  layoutVersion: number;
  ready: boolean;
  leftPanelOpen?: boolean;
  hasOpenPanel?: boolean;
  mobileSheetState?: MobileSheetState;
  headerLeft?: React.ReactNode;
  headerRight?: React.ReactNode;
  liveComposerUser?: { pubKey: string; name?: string } | null;
  onPostLiveNote?: (
    content: string
  ) => Promise<{ eventId: string; irisUrl: string; event: NostrEvent } | null>;
  onFocusLivePost?: (focus: { pubKey: string; eventId?: string; event?: NostrEvent }) => void;
  onSelectUser: (pubKey: string) => void;
  onViewAsUser: (pubKey: string) => void;
  onResetToDefault: () => void;
  onClickBackground?: () => void;
  onLiveCardExpandedChange?: (expanded: boolean) => void;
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

const INFINITE_DEGREE = 1000;

const DIRECTION_OPTIONS: readonly { value: GraphDirection; label: string }[] = [
  { value: "outbound", label: "Follows" },
  { value: "mutual", label: "Mutual" },
  { value: "all", label: "All links" },
];

const COLOR_MODE_OPTIONS: readonly { value: GraphColorMode; label: string }[] = [
  { value: "clusters", label: "Clusters" },
  { value: "distance", label: "Distance" },
];

const NetworkGraph: React.FC<NetworkGraphProps> = ({
  rootPubKey,
  selectedPubKey,
  centerRequest = null,
  isDefaultRoot,
  layoutVersion,
  ready,
  leftPanelOpen = false,
  mobileSheetState = "closed",
  hasOpenPanel = false,
  headerLeft,
  headerRight,
  liveComposerUser = null,
  onPostLiveNote,
  onFocusLivePost,
  onSelectUser,
  onViewAsUser,
  onResetToDefault,
  onClickBackground,
  onLiveCardExpandedChange,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const controlChipsScrollRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<NetworkGraphRenderer | null>(null);
  const layoutWorkerRef = useRef<Worker | null>(null);
  const liveStreamRef = useRef<LiveNostrActivityStream | null>(null);
  const graphDataRef = useRef<VisualGraphPayload | null>(null);
  const runIdRef = useRef(0);
  const lastGraphClickPubKeyRef = useRef<string | null>(null);
  const prevSyncedPubKeyRef = useRef<string>(selectedPubKey);
  const pendingCenterPubKeyRef = useRef<string | null>(null);
  const lastCenterSeqRef = useRef(0);
  const liveScrollRef = useRef<HTMLDivElement | null>(null);
  const liveStickToBottomRef = useRef(true);
  const liveProgrammaticScrollUntilRef = useRef(0);
  const pendingLiveRef = useRef<LiveWhisperItem[]>([]);
  const liveWhisperThrottleRef = useRef<LiveWhisperThrottle>(new LiveWhisperThrottle());
  const pendingLiveListsRef = useRef<Map<string, NostrListEvent>>(new Map());
  const liveListFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootPubKeyRef = useRef<string>(rootPubKey.toLowerCase());
  rootPubKeyRef.current = rootPubKey.toLowerCase();
  const liveOpenedAtRef = useRef<number>(Date.now());

  const settings = useAppSettings();
  const showDistance = settings.graphMaxDistance;
  const nodeLimit = settings.graphNodeLimit ?? defaultNodeLimit();
  const direction = settings.graphDirection;
  const colorMode = settings.graphColorMode;
  const showAvatars = settings.showAvatars;
  const showClusterLabels = settings.showClusterLabels;
  const is3D = settings.graphIs3D;
  const flyMode3D = settings.graph3DFlyMode;
  const primaryCurrency = settings.primaryCurrency;
  const exchangeRates = useExchangeRates(primaryCurrency);
  const liveEnabled = settings.liveEnabled;
  const [pointerLocked, setPointerLocked] = useState(false);
  const [isTouchDevice, setIsTouchDevice] = useState(() => {
    if (typeof window === "undefined") return false;
    return (
      window.matchMedia?.("(pointer: coarse)").matches === true ||
      (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0)
    );
  });
  useHorizontalWheelScroll(controlChipsScrollRef, true, 28);
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 768
  );
  // On mobile viewports, always start the Live widget minimized even if expanded on desktop before.
  const [mobileLiveOpen, setMobileLiveOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobileViewport((prev) => {
        if (mobile && !prev) setMobileLiveOpen(false);
        return mobile;
      });
      setIsTouchDevice(
        window.matchMedia?.("(pointer: coarse)").matches === true ||
          (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0)
      );
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const liveFeedOpen = isMobileViewport ? mobileLiveOpen : (settings.liveFeedOpen ?? true);
  const setShowDistance = useCallback(
    (next: number) => settingsStore.update({ graphMaxDistance: next }),
    []
  );
  const setDirection = useCallback(
    (next: GraphDirection) => settingsStore.update({ graphDirection: next }),
    []
  );
  const setColorMode = useCallback(
    (next: GraphColorMode) => settingsStore.update({ graphColorMode: next }),
    []
  );
  const toggleIs3D = useCallback(
    () => settingsStore.update({ graphIs3D: !settingsStore.getState().graphIs3D }),
    []
  );
  const toggleClusterLabels = useCallback(
    () =>
      settingsStore.update({
        showClusterLabels: !settingsStore.getState().showClusterLabels,
      }),
    []
  );
  const toggleLiveEnabled = useCallback(() => {
    const next = !settingsStore.getState().liveEnabled;
    if (next) liveOpenedAtRef.current = Date.now();
    settingsStore.update({ liveEnabled: next });
  }, []);
  const toggleLiveFeedOpen = useCallback(() => {
    if (isMobileViewport) {
      setMobileLiveOpen((prev) => {
        if (!prev) liveOpenedAtRef.current = Date.now();
        return !prev;
      });
      return;
    }
    const cur = settingsStore.getState().liveFeedOpen ?? true;
    if (!cur) liveOpenedAtRef.current = Date.now();
    settingsStore.update({ liveFeedOpen: !cur });
  }, [isMobileViewport]);
  const [liveStats, setLiveStats] = useState<LiveActivityStats | null>(null);
  const [liveFeed, setLiveFeed] = useState<LiveWhisperItem[]>([]);
  const [livePinned, setLivePinned] = useState(true);
  const [liveUnreadCount, setLiveUnreadCount] = useState(0);
  const [liveNoteDraft, setLiveNoteDraft] = useState("");
  const [livePostError, setLivePostError] = useState<string | null>(null);
  const liveFeedSeqRef = useRef(0);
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
  const onFocusLivePostRef = useRef(onFocusLivePost);
  onFocusLivePostRef.current = onFocusLivePost;
  const onClickBackgroundRef = useRef(onClickBackground);
  onClickBackgroundRef.current = onClickBackground;
  const hasOpenPanelRef = useRef(hasOpenPanel);
  hasOpenPanelRef.current = hasOpenPanel;
  const pubKeyIndexMapRef = useRef<Map<string, number>>(new Map());

  // Mount WebGL renderer & layout worker once
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const labelCanvas = labelCanvasRef.current;
    if (!glCanvas || !labelCanvas) return;

    const renderer = new NetworkGraphRenderer(glCanvas, labelCanvas, {
      onHoverNode: (index) => {
        if (index < 0) return;
        const d = graphDataRef.current;
        if (!d || !d.pubKeys[index]) return;
        if (!hasRealDisplayName(d.names[index], d.nip05s[index]) || !d.pictures[index]) {
          requestMissingProfiles([d.pubKeys[index]], (profile) => {
            void graphClient.upsertProfile(profile);
          });
        }
      },
      onClickNode: (index, liveEvent) => {
        const d = graphDataRef.current;
        if (!d || !d.pubKeys[index]) return;
        if (liveEvent?.eventId && onFocusLivePostRef.current) {
          const targetPk = (liveEvent.pubKey || d.pubKeys[index]).toLowerCase();
          lastGraphClickPubKeyRef.current = targetPk;
          onFocusLivePostRef.current({
            pubKey: targetPk,
            eventId: liveEvent.eventId,
            event: liveEvent.event as NostrEvent | undefined,
          });
          return;
        }
        lastGraphClickPubKeyRef.current = d.pubKeys[index];
        onSelectRef.current(d.pubKeys[index]);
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
      onPointerLockChange: (locked) => {
        setPointerLocked(locked);
      },
      canLockPointerOnEmptyClick: () => !hasOpenPanelRef.current,
      onRequestVisibleProfiles: (pubKeys) => {
        if (pubKeys.length === 0) return;
        requestMissingProfiles(pubKeys, (profile) => {
          void graphClient.upsertProfile(profile);
        });
      },
      onFps: (val) => setFps(val),
    });
    renderer.set3DFlyMode(settingsStore.getState().graph3DFlyMode);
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
        const pendingCenter = pendingCenterPubKeyRef.current;
        if (pendingCenter && renderer.focusPubKey(pendingCenter)) {
          pendingCenterPubKeyRef.current = null;
        }
      }
    };
    layoutWorkerRef.current = layoutWorker;

    const ro = new ResizeObserver(() => renderer.resize());
    if (containerRef.current) ro.observe(containerRef.current);
    const unsubExternalHover = subscribeHoveredGraphUser((pubKey) => {
      renderer.setExternalHoverPubKey(pubKey);
    });

    return () => {
      unsubExternalHover();
      ro.disconnect();
      if (liveListFlushTimerRef.current !== null) {
        clearTimeout(liveListFlushTimerRef.current);
        liveListFlushTimerRef.current = null;
      }
      pendingLiveListsRef.current.clear();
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
      if (
        rendererRef.current?.isPointerLocked() ||
        rendererRef.current?.wasPointerLockJustExited()
      ) {
        return;
      }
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

  // Smoothly center the camera on a user selected from Search if present in the rendered graph
  // (never re-extract or reset the entire graph layout just for changing selected user).
  useEffect(() => {
    if (!centerRequest || centerRequest.seq === lastCenterSeqRef.current) return;
    lastCenterSeqRef.current = centerRequest.seq;
    const targetPk = centerRequest.pubKey.toLowerCase();
    rendererRef.current?.focusPubKey(targetPk);
    pendingCenterPubKeyRef.current = null;
  }, [centerRequest]);

  useEffect(() => {
    rendererRef.current?.setMode(is3D);
    layoutWorkerRef.current?.postMessage({ type: "setMode", is3D });
  }, [is3D]);

  useEffect(() => {
    rendererRef.current?.set3DFlyMode(flyMode3D);
  }, [flyMode3D]);

  const handleVirtualFlightInput = useCallback((forward: number, right: number, up: number) => {
    rendererRef.current?.setVirtualMoveInput(forward, right, up);
  }, []);

  useEffect(() => {
    rendererRef.current?.setColorMode(colorMode);
  }, [colorMode]);

  useEffect(() => {
    rendererRef.current?.setShowAvatars(showAvatars);
  }, [showAvatars]);

  useEffect(() => {
    rendererRef.current?.setShowClusterLabels(showClusterLabels);
  }, [showClusterLabels]);

  // Update graph canvas labels, avatars, and local subgraph cache in-place on live kind 0 updates
  useEffect(() => {
    return graphClient.subscribeProfiles((profile) => {
      rendererRef.current?.updateProfile(profile);
      const pk = profile.pubKey.toLowerCase();
      const d = graphDataRef.current;
      if (d) {
        const idx = pubKeyIndexMapRef.current.get(pk);
        if (idx !== undefined && d.pubKeys[idx] === pk) {
          if (profile.name) d.names[idx] = profile.name;
          if (profile.nip05) d.nip05s[idx] = profile.nip05;
          if (profile.picture) d.pictures[idx] = profile.picture;
        }
      }
    });
  }, []);

  // Connect nostr-pubsub (relays + P2P FIPS/WebRTC) whenever the Live feature checkbox is enabled
  // (on by default on both desktop and mobile, independent of whether the Live feed widget is open).
  const effectiveLiveMode: LiveStreamMode = liveEnabled ? "live" : "off";

  useEffect(() => {
    if (!ready) return;
    if (effectiveLiveMode === "off") {
      liveStreamRef.current?.setMode("off");
      rendererRef.current?.clearLiveEffects();
      setLiveStats(null);
      return;
    }

    let cancelled = false;
    const existing = liveStreamRef.current;
    if (existing) {
      if (graphDataRef.current) {
        existing.setGraphIndex(
          graphDataRef.current.pubKeys,
          graphDataRef.current.overmutedPubKeys
        );
      }
      existing.setMode(effectiveLiveMode);
      return;
    }

    const pushWhisper = (
      srcIdx: number,
      category: LiveEventCategory,
      dstIdx?: number,
      preview?: LiveEventPreview,
      extra?: {
        explicitDst?: {
          pubKey: string;
          idx: number;
          name?: string;
          nip05?: string;
          picture?: string | null;
          distance?: number;
          mutual?: number;
        };
        actionLabel?: string;
      }
    ) => {
      const d = graphDataRef.current;
      if (!d || !d.pubKeys[srcIdx]) return;
      const srcPubKey = d.pubKeys[srcIdx];
      const srcName = d.names[srcIdx] || "";
      const srcNip05 = d.nip05s[srcIdx] || undefined;
      const srcPicture = d.pictures[srcIdx] ?? null;
      const srcDistance = d.distances[srcIdx] ?? 1000;
      const srcMutual = d.mutualFriendCounts[srcIdx] ?? 0;
      const hasExplicitDst = Boolean(extra?.explicitDst?.pubKey);
      const hasIdxDst = !hasExplicitDst && dstIdx !== undefined && Boolean(d.pubKeys[dstIdx]);
      const dstPubKey = hasExplicitDst
        ? extra!.explicitDst!.pubKey
        : hasIdxDst
          ? d.pubKeys[dstIdx!]
          : undefined;
      const resolvedDstIdx = hasExplicitDst
        ? extra!.explicitDst!.idx
        : hasIdxDst
          ? dstIdx
          : undefined;
      const dstName = hasExplicitDst
        ? extra!.explicitDst!.name
        : hasIdxDst
          ? d.names[dstIdx!] || ""
          : undefined;
      const dstNip05 = hasExplicitDst
        ? extra!.explicitDst!.nip05
        : hasIdxDst
          ? d.nip05s[dstIdx!] || undefined
          : undefined;
      const dstPicture = hasExplicitDst
        ? extra!.explicitDst!.picture
        : hasIdxDst
          ? (d.pictures[dstIdx!] ?? null)
          : undefined;
      const dstDistance = hasExplicitDst
        ? extra!.explicitDst!.distance
        : hasIdxDst
          ? (d.distances[dstIdx!] ?? 1000)
          : undefined;
      const dstMutual = hasExplicitDst
        ? extra!.explicitDst!.mutual
        : hasIdxDst
          ? (d.mutualFriendCounts[dstIdx!] ?? 0)
          : undefined;
      const now = Date.now();
      if (!liveWhisperThrottleRef.current.allow(srcPubKey, now)) {
        return;
      }
      const id = ++liveFeedSeqRef.current;
      const nextItem: LiveWhisperItem = {
        id,
        ts: now,
        category,
        preview,
        srcIdx,
        srcPubKey,
        srcName,
        srcNip05,
        srcPicture,
        srcDistance,
        srcMutual,
        dstIdx: resolvedDstIdx,
        dstPubKey,
        dstName,
        dstNip05,
        dstPicture,
        dstDistance,
        dstMutual,
        actionLabel: extra?.actionLabel,
      };
      const dedupMatch = (item: LiveWhisperItem) =>
        (preview?.irisUrl && item.preview?.irisUrl === preview.irisUrl) ||
        (now - item.ts < LIVE_WHISPER_DEDUP_MS &&
          item.srcPubKey === srcPubKey &&
          item.dstPubKey === dstPubKey &&
          item.category === category &&
          item.actionLabel === extra?.actionLabel);

      if (!liveStickToBottomRef.current) {
        pendingLiveRef.current = [
          ...pendingLiveRef.current.filter((item) => !dedupMatch(item)),
          nextItem,
        ].slice(-LIVE_WHISPER_SCROLLED_MAX);
        setLiveUnreadCount(pendingLiveRef.current.length);
        return;
      }

      setLiveFeed((prev) => [...prev.filter((item) => !dedupMatch(item)), nextItem].slice(-LIVE_WHISPER_MAX));
    };

    import("../utils/liveActivityStream")
      .then(({ LIVE_CATEGORY_RGB, LiveNostrActivityStream }) => {
        if (cancelled) return;
        let stream = liveStreamRef.current;
        if (!stream) {
          stream = new LiveNostrActivityStream({
            onTwinkle: (nodeIdx, category, fromP2P, preview) => {
              const catMeta = LIVE_CATEGORY_META[category];
              const glyph = preview?.reactionEmoji || catMeta.glyph;
              const d = graphDataRef.current;
              const actorPk = d?.pubKeys[nodeIdx]?.toLowerCase();
              const targetPk = (
                preview?.event?.pubkey ??
                (category === "reaction" || category === "repost" || category === "zap"
                  ? preview?.targetPubKey ?? actorPk
                  : actorPk)
              )?.toLowerCase();
              const eventId = preview?.event?.id ?? preview?.eventId;
              const eventContext =
                targetPk && eventId
                  ? { pubKey: targetPk, eventId, event: preview?.event }
                  : undefined;
              rendererRef.current?.triggerTwinkle(
                nodeIdx,
                LIVE_CATEGORY_RGB[category],
                fromP2P ? 1.25 : 1.0,
                glyph,
                false,
                eventContext
              );
              // When relayGraphUpdates is enabled, kind 3 / 10000 whispers wait ~120ms for
              // applyEventsWithDiffs so single-user changes display "followed/muted <user>".
              if (
                (preview?.kind === 3 || preview?.kind === 10000) &&
                settingsStore.getState().relayGraphUpdates
              ) {
                return;
              }
              pushWhisper(nodeIdx, category, undefined, preview);
            },
            onMention: (srcIdx, dstIdx, category, _fromP2P, preview) => {
              const catMeta = LIVE_CATEGORY_META[category];
              const glyph = preview?.reactionEmoji || catMeta.glyph;
              const sparkleIcon =
                category === "reaction"
                  ? {
                      kind: "reaction" as const,
                      emoji: preview?.reactionEmoji,
                      emojiUrl: preview?.reactionEmojiUrl,
                    }
                  : category === "zap"
                    ? { kind: "zap" as const }
                    : category === "repost"
                      ? { kind: "repost" as const }
                      : { kind: "reply" as const };
              const d = graphDataRef.current;
              const srcPk = d?.pubKeys[srcIdx]?.toLowerCase();
              const dstPk = d?.pubKeys[dstIdx]?.toLowerCase();
              const targetPk = (
                preview?.event?.pubkey ??
                (category === "reaction" || category === "repost" || category === "zap"
                  ? preview?.targetPubKey ?? dstPk ?? srcPk
                  : srcPk)
              )?.toLowerCase();
              const eventId = preview?.event?.id ?? preview?.eventId;
              const eventContext =
                targetPk && eventId
                  ? { pubKey: targetPk, eventId, event: preview?.event }
                  : undefined;
              rendererRef.current?.triggerMention(
                srcIdx,
                dstIdx,
                LIVE_CATEGORY_RGB[category],
                glyph,
                sparkleIcon,
                eventContext
              );
              pushWhisper(srcIdx, category, dstIdx, preview);
            },
            onProfile: (profile) => {
              void graphClient.upsertProfile(profile);
            },
            onListEvent: (event) => {
              if (!settingsStore.getState().relayGraphUpdates) return;
              const key = `${event.kind}:${event.pubkey.toLowerCase()}`;
              const prev = pendingLiveListsRef.current.get(key);
              if (!prev || event.created_at > prev.created_at) {
                pendingLiveListsRef.current.set(key, event);
              }
              if (liveListFlushTimerRef.current === null) {
                liveListFlushTimerRef.current = setTimeout(() => {
                  liveListFlushTimerRef.current = null;
                  if (pendingLiveListsRef.current.size === 0) return;
                  const batch = Array.from(pendingLiveListsRef.current.values());
                  pendingLiveListsRef.current.clear();
                  const affectsRoot = batch.some(
                    (ev) => ev.pubkey.toLowerCase() === rootPubKeyRef.current
                  );
                  void graphClient.applyEventsWithDiffs(batch, affectsRoot).then(({ diffs }) => {
                    const d = graphDataRef.current;
                    if (!d || diffs.length === 0) return;
                    for (const diff of diffs) {
                      const srcIdx = d.pubKeys.indexOf(diff.pubkey);
                      if (srcIdx < 0) continue;
                      const isMute = diff.kind === 10000;
                      const isUnfollow = diff.action === "unfollowed";
                      const icon = isMute
                        ? ("mute" as const)
                        : isUnfollow
                          ? ("unfollow" as const)
                          : ("follow" as const);
                      if (diff.action && diff.targetPubKey) {
                        const dstIdx = d.pubKeys.indexOf(diff.targetPubKey);
                        const explicitDst =
                          dstIdx >= 0
                            ? {
                                pubKey: diff.targetPubKey,
                                idx: dstIdx,
                                name: d.names[dstIdx] || diff.targetProfile?.name || "",
                                nip05: d.nip05s[dstIdx] || diff.targetProfile?.nip05,
                                picture: d.pictures[dstIdx] ?? diff.targetProfile?.picture ?? null,
                                distance: d.distances[dstIdx] ?? diff.targetDistance ?? 1000,
                                mutual: d.mutualFriendCounts[dstIdx] ?? diff.targetMutual ?? 0,
                              }
                            : {
                                pubKey: diff.targetPubKey,
                                idx: -1,
                                name: diff.targetProfile?.name || "",
                                nip05: diff.targetProfile?.nip05,
                                picture: diff.targetProfile?.picture ?? null,
                                distance: diff.targetDistance ?? 1000,
                                mutual: diff.targetMutual ?? 0,
                              };
                        if (dstIdx >= 0) {
                          rendererRef.current?.triggerMention(
                            srcIdx,
                            dstIdx,
                            isMute || isUnfollow ? [0.98, 0.44, 0.52] : [0.65, 0.55, 0.98],
                            isUnfollow ? "−" : "",
                            { kind: isMute ? "mute" : isUnfollow ? "unfollow" : "follow" }
                          );
                        }
                        pushWhisper(srcIdx, "other", undefined, { kind: diff.kind, icon }, {
                          explicitDst,
                          actionLabel: diff.action,
                        });
                      } else {
                        pushWhisper(srcIdx, "other", undefined, {
                          kind: diff.kind,
                          icon,
                          text: isMute ? "updated mutes" : "updated follows",
                        });
                      }
                    }
                  });
                }, 120);
              }
            },
            onStats: (stats) => setLiveStats(stats),
          });
          liveStreamRef.current = stream;
        }
        if (graphDataRef.current) {
          stream.setGraphIndex(
            graphDataRef.current.pubKeys,
            graphDataRef.current.overmutedPubKeys
          );
        }
        stream.setMode(effectiveLiveMode);
      })
      .catch((err) => {
        console.warn("Live Nostr stream unavailable:", err);
      });

    return () => {
      cancelled = true;
    };
  }, [ready, effectiveLiveMode]);

  // Only reset live event history when the root perspective itself changes (never on user selection)
  useEffect(() => {
    setLiveFeed([]);
    pendingLiveRef.current = [];
    liveWhisperThrottleRef.current.reset();
    liveOpenedAtRef.current = Date.now();
    liveStickToBottomRef.current = true;
    setLivePinned(true);
    setLiveUnreadCount(0);
  }, [rootPubKey]);

  // Extract visual subgraph from graphWorker and either incrementally patch ONLY added/removed
  // nodes & links (keeping existing stars + camera rock-steady) or start a fresh layout on root/scale changes.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const myRunId = ++runIdRef.current;
    const canTryPatch =
      graphDataRef.current !== null &&
      graphDataRef.current.pubKeys[graphDataRef.current.rootIndex]?.toLowerCase() ===
        rootPubKey.toLowerCase();
    if (!canTryPatch) {
      setExtracting(true);
      setHasSelection(false);
      setSpotlight(null);
    }

    const t0 = performance.now();
    graphClient
      .extractVisualSubgraph({
        maxDistance: showDistance,
        nodeLimit,
        direction,
        focusPubKey: rootPubKey,
      })
      .then((payload) => {
        if (cancelled || myRunId !== runIdRef.current) return;
        const extractMs = +(performance.now() - t0).toFixed(1);
        graphDataRef.current = payload;
        const pkMap = new Map<string, number>();
        for (let i = 0; i < payload.pubKeys.length; i++) {
          pkMap.set(payload.pubKeys[i], i);
        }
        pubKeyIndexMapRef.current = pkMap;
        liveStreamRef.current?.setGraphIndex(payload.pubKeys, payload.overmutedPubKeys);
        setMeta({
          nodeCount: payload.nodeCount,
          edgeCount: payload.edgeCount,
          userCountByDistance: payload.userCountByDistance,
          extractMs,
        });
        setExtracting(false);

        const patchPlan = canTryPatch ? rendererRef.current?.patchGraph(payload) ?? null : null;
        if (patchPlan) {
          const distancesCopy = payload.distances.slice();
          const followersCopy = payload.followerCounts.slice();
          const edgesCopy = payload.edges.slice();
          const flagsCopy = payload.edgeFlags.slice();
          const seedPosCopy = patchPlan.seedPositions.slice();
          const clusterIdsCopy = patchPlan.clusterIds.slice();
          const clusterSizesCopy = patchPlan.clusterSizes.slice();
          const pinnedCopy = patchPlan.pinnedMask.slice();

          layoutWorkerRef.current?.postMessage(
            {
              type: "patch",
              runId: myRunId,
              nodeCount: payload.nodeCount,
              rootIndex: payload.rootIndex,
              is3D,
              distances: distancesCopy,
              followerCounts: followersCopy,
              edges: edgesCopy,
              edgeFlags: flagsCopy,
              seedPositions: seedPosCopy,
              clusterIds: clusterIdsCopy,
              clusterCount: patchPlan.clusterCount,
              clusterSizes: clusterSizesCopy,
              pinnedMask: pinnedCopy,
              hasChanges: patchPlan.hasChanges,
            },
            [
              distancesCopy.buffer,
              followersCopy.buffer,
              edgesCopy.buffer,
              flagsCopy.buffer,
              seedPosCopy.buffer,
              clusterIdsCopy.buffer,
              clusterSizesCopy.buffer,
              pinnedCopy.buffer,
            ]
          );
          return;
        }

        setHasSelection(false);
        setSpotlight(null);
        rendererRef.current?.clearLiveEffects();
        rendererRef.current?.setGraph(payload);
        if (selectedPubKey && selectedPubKey !== rootPubKey) {
          rendererRef.current?.setSelectedPubKey(selectedPubKey, false);
        }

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
  }, [ready, rootPubKey, layoutVersion, showDistance, nodeLimit, direction]);

  const handleNodeLimitChange = useCallback((nextLimit: number) => {
    settingsStore.update({ graphNodeLimit: nextLimit });
  }, []);

  const liveActive = liveEnabled;
  const liveConnected =
    liveActive && ((liveStats?.connectedRelays ?? 0) > 0 || (liveStats?.peerCount ?? 0) > 0);
  const isEmptyGraph = ready && !extracting && meta.nodeCount <= 1;
  const liveCardExpanded = liveFeedOpen && !spotlight && !isEmptyGraph;

  useEffect(() => {
    onLiveCardExpandedChange?.(liveCardExpanded);
  }, [liveCardExpanded, onLiveCardExpandedChange]);

  const handleSelectWhisperUser = useCallback(
    (pubKey: string, fallbackIdx: number) => {
      const pk = pubKey.toLowerCase();
      lastGraphClickPubKeyRef.current = pk;
      rendererRef.current?.setSelectedPubKey(pk);
      const currentIdx = graphDataRef.current?.pubKeys.indexOf(pk) ?? fallbackIdx;
      if (currentIdx >= 0) {
        rendererRef.current?.triggerTwinkle(currentIdx, [0.95, 0.98, 1.0], 1.0);
      }
      onSelectRef.current(pk);
    },
    []
  );

  const handleFocusWhisperPost = useCallback((item: LiveWhisperItem) => {
    const previewEvent = item.preview?.event;
    const targetPubKey = (
      previewEvent?.pubkey ??
      (item.category === "reaction" || item.category === "repost" || item.category === "zap"
        ? item.preview?.targetPubKey ?? item.dstPubKey ?? item.srcPubKey
        : item.srcPubKey)
    ).toLowerCase();
    const fallbackIdx =
      targetPubKey === item.dstPubKey?.toLowerCase() ? (item.dstIdx ?? -1) : item.srcIdx;

    lastGraphClickPubKeyRef.current = targetPubKey;
    rendererRef.current?.setSelectedPubKey(targetPubKey);
    const currentIdx = graphDataRef.current?.pubKeys.indexOf(targetPubKey) ?? fallbackIdx;
    if (currentIdx >= 0) {
      rendererRef.current?.triggerTwinkle(currentIdx, [0.95, 0.98, 1.0], 1.0);
    }

    if (onFocusLivePostRef.current) {
      onFocusLivePostRef.current({
        pubKey: targetPubKey,
        eventId: previewEvent?.id ?? item.preview?.eventId,
        event: previewEvent,
      });
    } else {
      onSelectRef.current(targetPubKey);
    }
  }, []);

  const flushPendingLive = useCallback(() => {
    const queued = pendingLiveRef.current;
    if (queued.length === 0) return;
    pendingLiveRef.current = [];
    setLiveUnreadCount(0);
    // Only animate the latest flushed item so flushing a backlog doesn't replay 20 animations at once.
    const cutoff = Date.now();
    liveOpenedAtRef.current = cutoff;
    const stamped = queued.map((item, idx) =>
      idx === queued.length - 1 ? { ...item, ts: cutoff + 1 } : { ...item, ts: cutoff - 1 }
    );
    setLiveFeed((prev) => [...prev, ...stamped].slice(-LIVE_WHISPER_MAX));
  }, []);

  const scrollLiveToBottom = useCallback(() => {
    const el = liveScrollRef.current;
    if (el && Math.abs(el.scrollTop) > 1) {
      liveProgrammaticScrollUntilRef.current = Date.now() + 800;
    }
    liveStickToBottomRef.current = true;
    setLivePinned(true);
    setLiveUnreadCount(0);
    flushPendingLive();
    if (el) {
      el.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [flushPendingLive]);

  const handleSubmitLiveNote = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!liveComposerUser || !onPostLiveNote) return;
      const text = liveNoteDraft.trim();
      if (!text) return;

      setLiveNoteDraft("");
      setLivePostError(null);

      const pk = liveComposerUser.pubKey.toLowerCase();
      const d = graphDataRef.current;
      const srcIdx = d ? d.pubKeys.indexOf(pk) : -1;
      const srcName =
        (srcIdx >= 0 && d ? d.names[srcIdx] : "") || liveComposerUser.name || "";
      const srcNip05 = srcIdx >= 0 && d ? d.nip05s[srcIdx] || undefined : undefined;
      const srcPicture = srcIdx >= 0 && d ? (d.pictures[srcIdx] ?? null) : null;
      const srcDistance =
        srcIdx >= 0 && d ? (d.distances[srcIdx] ?? 1000) : pk === rootPubKey.toLowerCase() ? 0 : 1000;
      const srcMutual = srcIdx >= 0 && d ? (d.mutualFriendCounts[srcIdx] ?? 0) : 0;

      if (srcIdx >= 0) {
        rendererRef.current?.triggerTwinkle(srcIdx, [0.3, 0.94, 1.0], 1.25);
      }

      const id = ++liveFeedSeqRef.current;
      const now = Date.now();
      liveWhisperThrottleRef.current.recordAccepted(pk, now);
      const scrollEl = liveScrollRef.current;
      if (scrollEl && Math.abs(scrollEl.scrollTop) > 1) {
        liveProgrammaticScrollUntilRef.current = now + 800;
      }
      liveStickToBottomRef.current = true;
      setLivePinned(true);
      setLiveUnreadCount(0);
      const queued = pendingLiveRef.current;
      pendingLiveRef.current = [];
      const stampedQueued = queued.map((item) => ({ ...item, ts: Math.min(item.ts, liveOpenedAtRef.current - 1) }));
      setLiveFeed((prev) =>
        [
          ...prev,
          ...stampedQueued,
          {
            id,
            ts: now,
            category: "note" as const,
            preview: { icon: "note" as const, text },
            srcIdx,
            srcPubKey: pk,
            srcName,
            srcNip05,
            srcPicture,
            srcDistance,
            srcMutual,
          },
        ].slice(-LIVE_WHISPER_MAX)
      );
      liveScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });

      void onPostLiveNote(text)
        .then((res) => {
          if (!res) return;
          setLiveFeed((prev) =>
            prev.map((item) =>
              item.id === id
                ? {
                    ...item,
                    preview: {
                      ...item.preview,
                      icon: "note",
                      text,
                      irisUrl: res.irisUrl,
                      eventId: res.eventId,
                      event: res.event,
                    },
                  }
                : item
            )
          );
        })
        .catch((err) => {
          setLiveFeed((prev) => prev.filter((item) => item.id !== id));
          setLiveNoteDraft((cur) => (cur ? cur : text));
          setLivePostError(err instanceof Error ? err.message : "Could not sign message.");
        });
    },
    [liveComposerUser, liveNoteDraft, onPostLiveNote, rootPubKey]
  );

  const hideOnMobileSheet = mobileSheetState !== "closed" ? "hidden md:flex" : "flex";

  const availableDegrees = (() => {
    const out: number[] = [];
    for (let d = 1; d <= 4; d++) {
      if (meta.userCountByDistance.length <= 1 || (meta.userCountByDistance[d] ?? 0) > 0) {
        out.push(d);
      }
    }
    return out.length > 0 ? out : [1, 2, 3, 4];
  })();
  const effectiveDegree =
    showDistance === INFINITE_DEGREE || availableDegrees.includes(showDistance)
      ? showDistance
      : availableDegrees[availableDegrees.length - 1];

  const totalReachableCount = meta.userCountByDistance.reduce(
    (sum, count, idx) => (idx >= 1 ? sum + (count ?? 0) : sum),
    0
  );

  const degreeOptions = [
    ...availableDegrees.map((d) => ({
      value: d,
      label: `${d}°`,
      meta: meta.userCountByDistance[d] ? formatCompact(meta.userCountByDistance[d]) : undefined,
    })),
    {
      value: INFINITE_DEGREE,
      label: "∞",
      meta: totalReachableCount > 0 ? formatCompact(totalReachableCount) : undefined,
    },
  ];

  const nodeLimitOptions = NODE_LIMIT_OPTIONS.map((opt) => ({
    value: opt,
    label: formatCompact(opt),
  }));

  const controlChips = (
    <>
      <GlassSelect
        ariaLabel="Follow distance limit"
        title="Maximum follow distance from current root"
        value={effectiveDegree}
        options={degreeOptions}
        onChange={setShowDistance}
        minMenuWidth={128}
      />

      <GlassSelect
        ariaLabel="Node render limit"
        title="Maximum visible stars"
        value={nodeLimit}
        options={nodeLimitOptions}
        onChange={handleNodeLimitChange}
        minMenuWidth={108}
      />

      <GlassSelect
        ariaLabel="Link filter"
        title="Visible follow link type"
        value={direction}
        options={DIRECTION_OPTIONS}
        onChange={setDirection}
        minMenuWidth={124}
      />

      <GlassSelect
        ariaLabel="Color mode"
        title="Node coloring mode"
        value={colorMode}
        options={COLOR_MODE_OPTIONS}
        onChange={setColorMode}
        minMenuWidth={124}
      />

      <GlassCheckboxChip
        label="3D"
        checked={is3D}
        onToggle={toggleIs3D}
        title={
          is3D
            ? "Switch to 2D map view (pan & zoom to cursor)"
            : flyMode3D
              ? "Switch to 3D fly view (WASD fly, FPS mouse look)"
              : "Switch to 3D orbit view (drag rotate, pinch/scroll zoom, 2-finger/Shift-drag pan)"
        }
      />

      <GlassCheckboxChip
        label="Top users"
        checked={showClusterLabels}
        onToggle={toggleClusterLabels}
        title="Always display top representative users on clusters"
      />
    </>
  );

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#090b13] text-slate-100 select-none">
      {/* Full-viewport interactive WebGL + Canvas2D overlay */}
      <div ref={containerRef} className="absolute inset-0">
        <canvas ref={glCanvasRef} className="absolute inset-0 block w-full h-full" />
        <canvas ref={labelCanvasRef} className="absolute inset-0 block w-full h-full touch-none" />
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
          <div
            ref={controlChipsScrollRef}
            data-testid="graph-control-chips"
            className="order-3 md:order-2 basis-full md:basis-auto md:flex-1 min-w-0 pointer-events-auto flex items-center gap-1.5 overflow-x-auto overscroll-x-contain no-scrollbar py-0.5"
          >
            {controlChips}
          </div>
        </div>
      </div>

      {/* Loading / subgraph building indicator */}
      {(!ready || extracting) && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/55 pointer-events-none">
          <div className="flex items-center gap-2 px-3.5 py-2 rounded-full border glass-popover text-xs text-slate-200">
            <span className="loading loading-spinner loading-xs text-violet-400" />
            <span>{!ready ? "Loading graph…" : "Building subgraph…"}</span>
          </div>
        </div>
      )}

      {/* Empty-graph recovery */}
      {isEmptyGraph && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/75 p-4">
          <div className="max-w-sm rounded-2xl border glass-popover p-5 text-center flex flex-col items-center gap-3">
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
                className="px-4 py-2 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer"
              >
                Reset to default graph
              </button>
            )}
          </div>
        </div>
      )}

      {/* Collapsible bottom-left Live activity card (aligned to left border, sharing left column below profile card) */}
      {!spotlight && !isEmptyGraph && (
        <div
          className={`${hideOnMobileSheet} pointer-events-auto absolute bottom-11 left-3 md:left-4 z-20 flex-col items-start text-left ${
            liveFeedOpen
              ? "w-[calc(100vw-5.25rem)] md:w-[320px] xl:w-[348px]"
              : "w-auto"
          }`}
        >
          <div
            className={`w-full overflow-hidden border glass-control transition-colors ${
              liveFeedOpen ? "rounded-2xl" : "rounded-full"
            }`}
          >
            {/* Card header: Live checkbox toggles stream independently of expand/collapse chevron */}
            <div className="w-full flex items-center justify-between gap-1 px-2 py-1 text-xs font-medium text-slate-100">
              <button
                type="button"
                role="checkbox"
                aria-checked={liveEnabled}
                data-testid="live-enabled-checkbox"
                onClick={toggleLiveEnabled}
                title={
                  liveEnabled
                    ? "Pause live Nostr activity on the graph"
                    : "Enable live Nostr activity on the graph"
                }
                className="flex items-center gap-1.5 py-0.5 pl-0.5 pr-1 rounded-full text-left hover:text-white transition-colors cursor-pointer shrink-0"
              >
                <span
                  className={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border transition-colors shrink-0 ${
                    liveEnabled
                      ? "bg-violet-500 border-violet-400 text-white"
                      : "bg-slate-900/60 border-slate-500/70 text-transparent"
                  }`}
                  aria-hidden="true"
                >
                  <svg viewBox="0 0 16 16" fill="currentColor" className="w-2.5 h-2.5">
                    <path
                      fillRule="evenodd"
                      d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </span>
                <span
                  className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                    !liveActive
                      ? "bg-slate-500"
                      : liveConnected
                        ? "bg-emerald-400 animate-pulse"
                        : "bg-amber-400 animate-pulse"
                  }`}
                />
                <span className={liveEnabled ? "text-slate-100" : "text-slate-400"}>Live</span>
              </button>
              <button
                type="button"
                data-testid="live-widget-toggle"
                onClick={toggleLiveFeedOpen}
                aria-expanded={liveFeedOpen}
                aria-label={liveFeedOpen ? "Collapse live feed" : "Expand live feed"}
                title={liveFeedOpen ? "Collapse live feed" : "Expand live feed"}
                className="flex-1 flex items-center justify-end py-0.5 pl-1.5 pr-0.5 text-slate-400 hover:text-white transition-colors cursor-pointer min-w-[22px]"
              >
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                    liveFeedOpen ? "rotate-0" : "rotate-180"
                  }`}
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>
            </div>

            {/* Fixed-size scrollable live event preview list (column-reverse anchored to bottom, rows smoothly expand & slide in from below) */}
            {liveFeedOpen && (
              <div className="relative border-t border-slate-700/50">
                <div
                  ref={liveScrollRef}
                  data-testid="live-feed-scroll"
                  onWheel={() => {
                    liveProgrammaticScrollUntilRef.current = 0;
                  }}
                  onPointerDown={() => {
                    liveProgrammaticScrollUntilRef.current = 0;
                  }}
                  onScroll={() => {
                    const el = liveScrollRef.current;
                    if (!el) return;
                    const atBottom = Math.abs(el.scrollTop) <= 18;
                    if (atBottom) {
                      liveProgrammaticScrollUntilRef.current = 0;
                    } else if (Date.now() < liveProgrammaticScrollUntilRef.current) {
                      return;
                    }
                    liveStickToBottomRef.current = atBottom;
                    setLivePinned(atBottom);
                    if (atBottom) {
                      if (pendingLiveRef.current.length > 0) {
                        flushPendingLive();
                      } else {
                        setLiveUnreadCount(0);
                      }
                    }
                  }}
                  className="px-2 py-1.5 h-[116px] overflow-y-auto overscroll-contain flex flex-col-reverse items-stretch gap-0.5 text-left"
                >
                  {liveFeed.length === 0 ? (
                    <div className="px-1 py-0.5 text-[11px] text-slate-400">
                      {!liveActive
                        ? "Live activity paused."
                        : liveConnected
                          ? "Listening for live events…"
                          : "Connecting to relays…"}
                    </div>
                  ) : (
                    liveFeed
                      .slice()
                      .reverse()
                      .map((item, revIdx) => {
                        const rowOpacity = revIdx < 3 ? "opacity-100" : "opacity-85";
                        const shouldAnimate = item.ts >= liveOpenedAtRef.current;
                        return (
                          <div
                            key={item.id}
                            data-testid="live-whisper-row"
                            className={
                              shouldAnimate
                                ? "live-whisper-slot live-whisper-slot-enter"
                                : "live-whisper-slot"
                            }
                          >
                            <div className="min-h-0 overflow-hidden">
                              <div
                                className={`${
                                  shouldAnimate ? "live-whisper-enter " : ""
                                }flex items-center justify-start text-left gap-1.5 rounded-lg px-1 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800/55 hover:opacity-100 transition-colors max-w-full ${rowOpacity}`}
                                title={
                                  item.actionLabel ||
                                  item.preview?.text ||
                                  LIVE_CATEGORY_META[item.category].title
                                }
                              >
                          {item.preview?.event || item.preview?.eventId || item.preview?.irisUrl ? (
                            <button
                              type="button"
                              data-testid="live-whisper-post-icon"
                              onClick={() => handleFocusWhisperPost(item)}
                              className="inline-flex items-center shrink-0 hover:scale-110 transition-transform cursor-pointer"
                              title="Focus post in profile"
                              aria-label="Focus post in profile"
                            >
                              <WhisperEventIcon category={item.category} preview={item.preview} />
                            </button>
                          ) : (
                            <WhisperEventIcon category={item.category} preview={item.preview} />
                          )}
                          <button
                            type="button"
                            onClick={() => handleSelectWhisperUser(item.srcPubKey, item.srcIdx)}
                            className="inline-flex items-center justify-start gap-1 shrink-0 hover:text-white transition-colors cursor-pointer"
                          >
                            <Avatar
                              width={15}
                              pubKey={item.srcPubKey}
                              name={item.srcName}
                              nip05={item.srcNip05}
                              picture={item.srcPicture ?? undefined}
                              showBadge={false}
                              showTooltip={false}
                            />
                            <UserName
                              pubKey={item.srcPubKey}
                              name={item.srcName}
                              nip05={item.srcNip05}
                              className="truncate max-w-[92px] text-left"
                            />
                            <Badge
                              size={8}
                              distance={item.srcDistance}
                              followedByFriendsCount={item.srcMutual}
                              className="shrink-0"
                            />
                          </button>
                          {item.dstPubKey && (
                            <>
                              {item.actionLabel ? (
                                <span
                                  data-testid="live-whisper-action"
                                  className="text-slate-400 shrink-0"
                                >
                                  {item.actionLabel}
                                </span>
                              ) : (
                                <span className="text-slate-500 shrink-0">→</span>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  handleSelectWhisperUser(item.dstPubKey!, item.dstIdx ?? -1)
                                }
                                className="inline-flex items-center justify-start gap-1 shrink-0 hover:text-white transition-colors cursor-pointer"
                              >
                                <Avatar
                                  width={15}
                                  pubKey={item.dstPubKey}
                                  name={item.dstName}
                                  nip05={item.dstNip05}
                                  picture={item.dstPicture ?? undefined}
                                  showBadge={false}
                                  showTooltip={false}
                                />
                                <UserName
                                  pubKey={item.dstPubKey}
                                  name={item.dstName}
                                  nip05={item.dstNip05}
                                  className="truncate max-w-[92px] text-left"
                                />
                                <Badge
                                  size={8}
                                  distance={item.dstDistance}
                                  followedByFriendsCount={item.dstMutual}
                                  className="shrink-0"
                                />
                              </button>
                            </>
                          )}
                          {(() => {
                            const displayPreviewText = item.preview?.zapSats
                              ? (() => {
                                  const amt = formatZapAmount(
                                    item.preview.zapSats,
                                    primaryCurrency,
                                    exchangeRates
                                  );
                                  return item.preview.zapComment
                                    ? `${amt} · ${item.preview.zapComment}`
                                    : amt;
                                })()
                              : item.preview?.text;
                            return displayPreviewText ? (
                              <button
                                type="button"
                                data-testid="live-whisper-post-btn"
                                onClick={() => handleFocusWhisperPost(item)}
                                className="truncate min-w-0 flex-1 text-left text-[10.5px] text-slate-400 hover:text-violet-200 hover:underline pl-0.5 transition-colors cursor-pointer"
                                title={`Focus post in profile: ${displayPreviewText}`}
                              >
                                {displayPreviewText}
                              </button>
                            ) : item.preview?.event || item.preview?.eventId || item.preview?.irisUrl ? (
                              <button
                                type="button"
                                data-testid="live-whisper-post-btn"
                                onClick={() => handleFocusWhisperPost(item)}
                                className="min-w-0 flex-1 h-4 cursor-pointer"
                                title="Focus post in profile"
                                aria-label="Focus post in profile"
                              />
                            ) : null;
                          })()}
                                </div>
                              </div>
                            </div>
                          );
                        })
                  )}
                </div>
                {!livePinned && (
                  <button
                    type="button"
                    data-testid="live-scroll-bottom"
                    onClick={scrollLiveToBottom}
                    aria-label="Scroll to latest live events"
                    title="Back to latest"
                    className="absolute bottom-2 right-2 z-10 inline-flex items-center justify-center gap-1 h-7 min-w-7 px-1.5 rounded-full border glass-popover text-slate-100 hover:text-white hover:border-violet-400/70 transition-colors cursor-pointer"
                  >
                    {liveUnreadCount > 0 && (
                      <span className="text-[10px] font-semibold tabular-nums text-violet-200 pl-0.5">
                        {liveUnreadCount > 99 ? "99+" : liveUnreadCount}
                      </span>
                    )}
                    <svg
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M10 3a.75.75 0 0 1 .75.75v10.638l3.96-4.158a.75.75 0 1 1 1.08 1.04l-5.25 5.5a.75.75 0 0 1-1.08 0l-5.25-5.5a.75.75 0 1 1 1.08-1.04l3.96 4.158V3.75A.75.75 0 0 1 10 3Z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </button>
                )}
              </div>
            )}

            {/* Simple optimistic Nostr note composer when signed in with write access */}
            {liveFeedOpen && liveComposerUser && onPostLiveNote && (
              <div className="border-t border-slate-700/50 px-2 py-1.5 flex flex-col gap-1">
                <form onSubmit={handleSubmitLiveNote} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    data-testid="live-note-input"
                    aria-label="What's up?"
                    value={liveNoteDraft}
                    onChange={(e) => {
                      setLiveNoteDraft(e.target.value);
                      if (livePostError) setLivePostError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        (e.currentTarget as HTMLInputElement).blur();
                      }
                    }}
                    placeholder="What's up?"
                    maxLength={500}
                    className="min-w-0 flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-400 focus:outline-none select-text px-1.5 py-0.5"
                  />
                  <button
                    type="submit"
                    data-testid="live-note-send"
                    disabled={!liveNoteDraft.trim()}
                    aria-label="Send note"
                    title="Post to Nostr"
                    className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                      <path d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z" />
                    </svg>
                  </button>
                </form>
                {livePostError && (
                  <div className="px-1.5 text-[10px] text-rose-300 truncate" role="alert">
                    {livePostError}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Click-spotlight directed connection summary pill */}
      {spotlight && !isEmptyGraph && (
        <div
          className={`${hideOnMobileSheet} absolute bottom-11 left-3 md:left-4 z-20 flex-wrap items-center gap-2.5 rounded-2xl border glass-panel px-3 py-2 text-xs max-w-[calc(100%-5rem)]`}
        >
          <Avatar
            width={26}
            pubKey={spotlight.pubKey}
            name={spotlight.isPlaceholder ? "" : spotlight.name}
            picture={spotlight.picture}
            showBadge={false}
            showTooltip={false}
          />
          <UserName
            pubKey={spotlight.pubKey}
            name={spotlight.isPlaceholder ? "" : spotlight.name}
            className="max-w-[150px] truncate"
            realClassName="font-semibold text-white"
            placeholderClassName="italic font-normal text-slate-300"
          />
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
              disabled={spotlight.followingCount === 0}
              onClick={() => onViewAsUser(spotlight.pubKey)}
              className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                spotlight.followingCount > 0
                  ? "glass-btn-primary cursor-pointer"
                  : "border border-slate-700/55 bg-slate-800/45 text-slate-400 opacity-60 cursor-not-allowed"
              }`}
              title={
                spotlight.followingCount > 0
                  ? "View graph from this user's perspective"
                  : "No follow list found for this user"
              }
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

      {/* Optional touchscreen 3D Virtual Flight Stick + Altitude Controls (only when 3D Fly Mode is enabled) */}
      {is3D && flyMode3D && isTouchDevice && !isEmptyGraph && mobileSheetState !== "expanded" && (
        <TouchFlightControls
          onMoveInput={handleVirtualFlightInput}
          className={`absolute left-3 md:left-4 z-20 transition-[bottom] duration-200 ${
            mobileSheetState === "compact"
              ? "bottom-[calc(46dvh+0.75rem)] md:bottom-[5.25rem]"
              : liveFeedOpen
                ? liveComposerUser && onPostLiveNote
                  ? "bottom-[15.75rem]"
                  : "bottom-[13.25rem]"
                : "bottom-[5.25rem]"
          }`}
        />
      )}

      {/* Floating Maps-style Bottom-Right Zoom & Fit Controls */}
      <div
        className={`absolute right-3 md:right-4 z-20 flex-col items-center gap-2 transition-[bottom] duration-200 ${
          mobileSheetState === "expanded"
            ? "hidden md:flex md:bottom-11"
            : mobileSheetState === "compact"
              ? "flex bottom-[calc(46dvh+0.75rem)] md:bottom-11"
              : "flex bottom-11"
        }`}
      >
        <div className="flex flex-col rounded-2xl border glass-control overflow-hidden">
          <button
            type="button"
            onClick={() => rendererRef.current?.zoomBy(0.68)}
            className="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-700/60 transition-colors cursor-pointer"
            aria-label="Zoom in"
            title="Zoom in"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M10.75 4.75a.75.75 0 00-1.5 0v4.5h-4.5a.75.75 0 000 1.5h4.5v4.5a.75.75 0 001.5 0v-4.5h4.5a.75.75 0 000-1.5h-4.5v-4.5z" />
            </svg>
          </button>
          <div className="h-px bg-slate-600/45" />
          <button
            type="button"
            onClick={() => rendererRef.current?.zoomBy(1.46)}
            className="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-700/60 transition-colors cursor-pointer"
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
          className="w-10 h-10 rounded-full border glass-control glass-control-interactive flex items-center justify-center text-slate-200 hover:text-white transition-colors cursor-pointer"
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
        className={`${hideOnMobileSheet} pointer-events-none absolute bottom-2.5 left-3 md:left-4 right-3 md:right-4 z-10 items-center justify-between gap-2 text-[11px] text-slate-400`}
      >
        <div className="glass-control border border-slate-700/55 px-2.5 py-1 rounded-full truncate">
          {meta.nodeCount.toLocaleString()} stars · {formatCompact(meta.edgeCount)} links
          {colorMode === "clusters" && clusterCount > 1 ? ` · ${clusterCount} clusters` : ""}
          {liveActive && liveStats
            ? `${liveStats.connectedRelays > 0 ? ` · ${liveStats.connectedRelays} relays` : ""}${
                liveStats.peerCount > 0 ? ` · ${liveStats.peerCount} P2P` : ""
              }${liveStats.totalMatched > 0 ? ` · ${liveStats.totalMatched} live` : ""}`
            : ""}
          {fps > 0 ? ` · ${fps} fps` : ""}
        </div>
        {is3D && flyMode3D && pointerLocked ? (
          <div
            data-testid="fly-pointer-lock-banner"
            className="hidden md:flex items-center gap-2 glass-control border border-violet-400/55 bg-violet-950/55 text-violet-100 px-3 py-1 rounded-full shrink-0"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-violet-300 animate-pulse" />
            <span>FPS look active · WASD fly · Space/Q up/down · Esc or right-click to unlock</span>
          </div>
        ) : (
          <div className="hidden lg:flex items-center gap-2 glass-control border border-slate-700/55 px-2.5 py-1 rounded-full shrink-0">
            <span>
              {spotlight
                ? "Click again to zoom · Esc to clear"
                : hasSelection
                  ? "Click again for links · Esc to clear"
                  : is3D
                    ? flyMode3D
                      ? "WASD fly · Drag or click canvas for FPS look"
                      : "Drag rotate · Scroll zoom · Shift/right-drag pan"
                    : "Click select · 2nd links · 3rd zoom · WASD pan"}
            </span>
            {is3D && flyMode3D && !isTouchDevice && (
              <button
                type="button"
                data-testid="fly-lock-mouse-btn"
                onClick={() => rendererRef.current?.requestPointerLock()}
                className="pointer-events-auto px-2 py-0.5 rounded-full bg-violet-500/25 hover:bg-violet-500/40 border border-violet-400/45 text-violet-100 text-[10px] font-medium transition-colors cursor-pointer"
                title="Capture mouse cursor for hands-free FPS mouse look (shortcut: F, Esc to exit)"
              >
                Lock mouse
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default NetworkGraph;
