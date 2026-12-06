import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserRouter as Router, Route, Routes, useParams, useNavigate } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import SearchBox from "./ui/SearchBox";
import ProfileCard from "./cards/ProfileCard";
import Explore from "./cards/Explore";
import Stats from "./cards/Stats";
import { Avatar } from "./ui/Avatar";
import { UserName } from "./ui/UserName";
import useLocalStorage from "./hooks/useLocalStorage";
import { resolveDisplayName } from "./utils/coolName";
import { fetchUserLiveFromRelays } from "./utils/liveNostr";
import {
  DEFAULT_SOCIAL_GRAPH_ROOT,
  LOCALSTORAGE_PUBLICKEY,
  graphClient,
} from "./worker/graphClient";
import type { GraphStatusSnapshot, ProfileSummary } from "./worker/protocol";
import type { MobileSheetState } from "./cards/NetworkGraph";

const NetworkGraph = lazy(() => import("./cards/NetworkGraph"));

const HEX_64 = /^[0-9a-f]{64}$/i;

function decodeRouteUser(param?: string): string | null {
  if (!param) return null;
  if (HEX_64.test(param)) return param.toLowerCase();
  try {
    const decoded = nip19.decode(param);
    if (decoded.type === "npub") return decoded.data;
    if (decoded.type === "nprofile") return decoded.data.pubkey;
  } catch {
    return null;
  }
  return null;
}

type PanelMode = "none" | "profile" | "menu" | "root";
type MenuTab = "explore" | "data";

const Main = () => {
  const { selectedUser: paramSelectedUser } = useParams();
  const navigate = useNavigate();
  const [viewAs, setViewAs] = useLocalStorage(LOCALSTORAGE_PUBLICKEY, DEFAULT_SOCIAL_GRAPH_ROOT);
  const [status, setStatus] = useState<GraphStatusSnapshot>(() => graphClient.getStatus());
  const [rootProfile, setRootProfile] = useState<ProfileSummary | null>(null);
  const manualViewAsRef = useRef(false);

  const normalizedViewAs = useMemo(
    () => (typeof viewAs === "string" && HEX_64.test(viewAs) ? viewAs.toLowerCase() : DEFAULT_SOCIAL_GRAPH_ROOT),
    [viewAs]
  );

  const isDefaultRoot = normalizedViewAs === DEFAULT_SOCIAL_GRAPH_ROOT;

  const selectedUser = useMemo(
    () => decodeRouteUser(paramSelectedUser),
    [paramSelectedUser]
  );

  const [panelMode, setPanelMode] = useState<PanelMode>(() => (selectedUser ? "profile" : "none"));
  const [rootCardOpen, setRootCardOpen] = useState(false);
  const [liveCardExpanded, setLiveCardExpanded] = useState<boolean>(
    () => typeof window === "undefined" || window.innerWidth >= 768
  );
  const [centerRequest, setCenterRequest] = useState<{ pubKey: string; seq: number } | null>(null);
  const centerSeqRef = useRef(0);
  const [menuTab, setMenuTab] = useState<MenuTab>("data");
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const [sheetDragY, setSheetDragY] = useState(0);
  const [sheetDragging, setSheetDragging] = useState(false);
  const sheetRef = useRef<HTMLElement | null>(null);
  const sheetBodyRef = useRef<HTMLDivElement | null>(null);
  const suppressHandleClickRef = useRef(false);

  // Open profile overlay automatically whenever a user route is selected; close if route cleared to /
  useEffect(() => {
    if (selectedUser) {
      setPanelMode((prev) => {
        if (prev !== "profile") setSheetExpanded(false);
        return "profile";
      });
    } else {
      setPanelMode((prev) => (prev === "profile" ? "none" : prev));
    }
  }, [selectedUser]);

  useEffect(() => {
    const unsubscribe = graphClient.subscribe(setStatus);
    void graphClient.ensureInitialized(normalizedViewAs);
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!status.ready) return;
    if (status.root !== normalizedViewAs) {
      void graphClient.setRoot(normalizedViewAs);
    }
  }, [normalizedViewAs, status.ready, status.root]);

  // Auto-recover on initial page load if stale localStorage points to an unknown/0-follow pubkey
  useEffect(() => {
    if (!status.ready || manualViewAsRef.current) return;
    if (status.root !== normalizedViewAs) return;
    if (normalizedViewAs === DEFAULT_SOCIAL_GRAPH_ROOT) return;
    const directFollows = status.stats.sizeByDistance[1] ?? 0;
    if (directFollows === 0) {
      setViewAs(DEFAULT_SOCIAL_GRAPH_ROOT);
      if (!paramSelectedUser) navigate("/", { replace: true });
    }
  }, [status.ready, status.root, status.stats.sizeByDistance, normalizedViewAs, setViewAs, paramSelectedUser, navigate]);

  useEffect(() => {
    if (!status.ready) return;
    let cancelled = false;
    graphClient
      .getProfileSummary(normalizedViewAs)
      .then((res) => {
        if (!cancelled) setRootProfile(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [normalizedViewAs, status.ready, status.version]);

  // Keep top-right root pill in sync immediately when live kind 0 profile updates arrive
  useEffect(() => {
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey !== normalizedViewAs) return;
      setRootProfile((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          profile: {
            ...prev.profile,
            name: profile.name || prev.profile.name,
            nip05: profile.nip05 ?? prev.profile.nip05,
            picture: profile.picture ?? prev.profile.picture,
            about: profile.about ?? prev.profile.about,
            website: profile.website ?? prev.profile.website,
          },
        };
      });
    });
  }, [normalizedViewAs]);

  // Always refresh the active "View as" root's recent kind 0 & kind 3 follow list from Nostr relays
  useEffect(() => {
    if (!status.ready) return;
    return fetchUserLiveFromRelays(
      normalizedViewAs,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: (event) => {
          void graphClient.applyEvents([event]);
        },
      },
      { force: true }
    );
  }, [normalizedViewAs, status.ready]);

  const onSelect = useCallback(
    (pubkey: string) => {
      navigate(`/${nip19.npubEncode(pubkey)}`);
      setPanelMode((prev) => {
        if (prev !== "profile") setSheetExpanded(false);
        return "profile";
      });
    },
    [navigate]
  );

  const onSelectFromSearch = useCallback(
    (pubkey: string) => {
      onSelect(pubkey);
      setCenterRequest({ pubKey: pubkey.toLowerCase(), seq: ++centerSeqRef.current });
    },
    [onSelect]
  );

  const handleViewAs = useCallback(
    (pubkey: string) => {
      manualViewAsRef.current = true;
      setViewAs(pubkey.toLowerCase());
    },
    [setViewAs]
  );

  const viewAsSelectedUser = useCallback(() => {
    if (selectedUser) {
      manualViewAsRef.current = true;
      setViewAs(selectedUser);
    }
  }, [selectedUser, setViewAs]);

  const resetToDefault = useCallback(() => {
    manualViewAsRef.current = false;
    setViewAs(DEFAULT_SOCIAL_GRAPH_ROOT);
    setPanelMode("none");
    setSheetExpanded(false);
    navigate("/");
  }, [setViewAs, navigate]);

  const closePanel = useCallback(() => {
    setPanelMode("none");
    setSheetExpanded(false);
    if (paramSelectedUser) {
      navigate("/");
    }
  }, [navigate, paramSelectedUser]);

  const toggleMenu = useCallback(() => {
    setPanelMode((prev) => {
      if (prev === "menu") return "none";
      setSheetExpanded(false);
      return "menu";
    });
  }, []);

  const handleRootAvatarClick = useCallback(() => {
    if (window.innerWidth >= 768) {
      setRootCardOpen((v) => !v);
    } else {
      setPanelMode((prev) => {
        if (prev === "root") return "none";
        setSheetExpanded(false);
        return "root";
      });
    }
  }, []);

  const finishSheetDrag = useCallback(
    (dy: number, dtMs: number) => {
      const velocity = dy / Math.max(16, dtMs);
      setSheetDragging(false);
      setSheetDragY(0);
      if (dy > 64 || (dy > 24 && velocity > 0.35)) {
        if (sheetExpanded && dy < 200 && velocity < 1.1) {
          setSheetExpanded(false);
        } else {
          closePanel();
        }
      } else if (dy < -42 || (dy < -18 && velocity < -0.35)) {
        setSheetExpanded(true);
      }
    },
    [sheetExpanded, closePanel]
  );

  // Mobile bottom-sheet touch drag (from grab handle OR anywhere on card when scrolled to top)
  useEffect(() => {
    const el = sheetRef.current;
    if (!el || panelMode === "none") return;

    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let lastY = 0;
    let fromHandle = false;
    let atTop = true;
    let lock: "none" | "sheet" | "scroll" | "horizontal" = "none";

    const isMobileViewport = () => window.innerWidth < 768;

    const onTouchStart = (e: TouchEvent) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      const t = e.touches[0];
      const target = e.target as HTMLElement | null;
      fromHandle = Boolean(target?.closest("[data-sheet-handle]"));
      // Don't hijack drags started inside horizontal avatar strips unless on handle
      if (!fromHandle && target?.closest(".overflow-x-auto")) {
        lock = "horizontal";
        return;
      }
      startX = t.clientX;
      startY = t.clientY;
      lastY = t.clientY;
      startTime = Date.now();
      atTop = (sheetBodyRef.current?.scrollTop ?? 0) <= 1;
      lock = "none";
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      if (lock === "scroll" || lock === "horizontal") return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      lastY = t.clientY;

      if (lock === "none") {
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          lock = "horizontal";
          return;
        }
        if (fromHandle && Math.abs(dy) > 5) {
          lock = "sheet";
          setSheetDragging(true);
        } else if (atTop && dy > 8 && Math.abs(dy) > Math.abs(dx)) {
          lock = "sheet";
          setSheetDragging(true);
        } else if (!sheetExpanded && dy < -10 && Math.abs(dy) > Math.abs(dx)) {
          const body = sheetBodyRef.current;
          const canScrollDown = body ? body.scrollHeight > body.clientHeight + 2 : false;
          if (!canScrollDown) {
            lock = "sheet";
            setSheetDragging(true);
          } else {
            lock = "scroll";
            return;
          }
        } else if (Math.abs(dy) > 8) {
          lock = "scroll";
          return;
        } else {
          return;
        }
      }

      if (lock === "sheet") {
        e.preventDefault();
        suppressHandleClickRef.current = true;
        const offset = dy >= 0 ? dy : sheetExpanded ? dy * 0.15 : Math.max(-90, dy * 0.45);
        setSheetDragY(offset);
      }
    };

    const onTouchEnd = () => {
      if (lock === "sheet") {
        const dy = lastY - startY;
        const dt = Date.now() - startTime;
        finishSheetDrag(dy, dt);
        setTimeout(() => {
          suppressHandleClickRef.current = false;
        }, 120);
      }
      lock = "none";
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [panelMode, sheetExpanded, finishSheetDrag]);

  // Also support mouse/pen pointer drag on mobile-width viewports (grab handle or non-interactive sheet header)
  const handleSheetPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === "touch" || e.button !== 0 || window.innerWidth >= 768) return;
      const target = e.target as HTMLElement | null;
      const fromHandle = Boolean(target?.closest("[data-sheet-handle]"));
      if (!fromHandle && target?.closest("button, a, input, select, .overflow-x-auto")) return;
      const atTop = (sheetBodyRef.current?.scrollTop ?? 0) <= 1;
      if (!fromHandle && !atTop) return;

      const startY = e.clientY;
      const startTime = Date.now();
      let dragging = false;
      let lastY = startY;

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        lastY = ev.clientY;
        if (!dragging) {
          if (fromHandle ? Math.abs(dy) > 5 : dy > 6) {
            dragging = true;
            suppressHandleClickRef.current = true;
            setSheetDragging(true);
          } else {
            return;
          }
        }
        const offset = dy >= 0 ? dy : sheetExpanded ? dy * 0.15 : Math.max(-90, dy * 0.45);
        setSheetDragY(offset);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (dragging) {
          finishSheetDrag(lastY - startY, Date.now() - startTime);
          setTimeout(() => {
            suppressHandleClickRef.current = false;
          }, 120);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [sheetExpanded, finishSheetDrag]
  );

  const rootResolvedName = resolveDisplayName(
    rootProfile?.profile.name,
    normalizedViewAs,
    rootProfile?.profile.nip05
  );

  const activeProfilePubKey = selectedUser ?? normalizedViewAs;
  const mobileSheetState: MobileSheetState =
    panelMode === "none" ? "closed" : sheetExpanded ? "expanded" : "compact";

  const headerLeft = (
    <SearchBox
      onSelect={onSelectFromSearch}
      profileCount={status.profileCount}
      graphVersion={status.version}
      menuOpen={panelMode === "menu"}
      onToggleMenu={toggleMenu}
    />
  );

  const headerRight = (
    <>
      <button
        type="button"
        onClick={handleRootAvatarClick}
        aria-expanded={rootCardOpen || panelMode === "root"}
        className={`pointer-events-auto flex items-center gap-2 h-10 md:h-11 rounded-full border shadow-xl backdrop-blur-xl px-1.5 md:pl-1.5 md:pr-2.5 transition-colors cursor-pointer ${
          rootCardOpen || panelMode === "root"
            ? "bg-violet-500/24 border-violet-400/60"
            : "bg-[#0e1322]/74 border-slate-600/55 hover:bg-slate-800/75 hover:border-slate-500/70"
        }`}
        title={`Viewing as ${rootResolvedName.text} — click to toggle follow distance list`}
        aria-label={`Viewing as ${rootResolvedName.text}`}
      >
        <Avatar
          width={30}
          pubKey={normalizedViewAs}
          name={rootProfile?.profile.name}
          nip05={rootProfile?.profile.nip05}
          picture={rootProfile?.profile.picture}
          distance={0}
          showBadge={true}
          showTooltip={false}
          lookupIfMissing={rootProfile !== null}
        />
        <UserName
          pubKey={normalizedViewAs}
          name={rootProfile?.profile.name}
          nip05={rootProfile?.profile.nip05}
          className="hidden md:inline text-xs max-w-[120px] truncate"
          realClassName="font-medium text-slate-100"
          placeholderClassName="italic font-normal text-slate-300"
          lookupIfMissing={rootProfile !== null}
        />
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          className={`hidden md:block w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-150 ${
            rootCardOpen ? "rotate-180" : ""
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
    </>
  );

  const renderViewingAsCardContent = (onCloseCard: () => void) => (
    <>
      <div
        data-sheet-handle="true"
        className="shrink-0 flex items-center justify-between gap-2 px-4 pt-1.5 md:pt-3.5 pb-2.5 border-b border-slate-800/80"
      >
        <button
          type="button"
          onClick={() => onSelect(normalizedViewAs)}
          className="flex items-center gap-2.5 min-w-0 text-left group cursor-pointer"
          title="Open profile details"
        >
          <Avatar
            width={34}
            pubKey={normalizedViewAs}
            name={rootProfile?.profile.name}
            nip05={rootProfile?.profile.nip05}
            picture={rootProfile?.profile.picture}
            distance={0}
            showBadge={true}
            showTooltip={false}
            lookupIfMissing={rootProfile !== null}
          />
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-violet-300/90 leading-none mb-0.5">
              Viewing as
            </div>
            <div className="text-sm truncate group-hover:underline">
              <UserName
                pubKey={normalizedViewAs}
                name={rootProfile?.profile.name}
                nip05={rootProfile?.profile.nip05}
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-slate-400"
                lookupIfMissing={rootProfile !== null}
              />
            </div>
          </div>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          {!isDefaultRoot && (
            <button
              type="button"
              onClick={resetToDefault}
              className="px-2.5 py-1 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/55 text-[11px] font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
            >
              Reset
            </button>
          )}
          <button
            type="button"
            onClick={onCloseCard}
            className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
            aria-label="Close viewing-as card"
            title="Close"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      </div>
      <div
        ref={panelMode === "root" ? sheetBodyRef : undefined}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4"
      >
        <Explore
          pubKey={normalizedViewAs}
          selectedPubKey={selectedUser ?? undefined}
          isDefaultRoot={isDefaultRoot}
          graphVersion={status.version}
          ready={status.ready}
          embedded={true}
          onResetToDefault={resetToDefault}
        />
      </div>
    </>
  );

  return (
    <div className="relative h-[100dvh] w-screen overflow-hidden bg-[#090b13] text-slate-100">
      {/* Fullscreen interactive social graph canvas */}
      <Suspense
        fallback={
          <div className="absolute inset-0 bg-[#090b13] flex items-center justify-center text-slate-400 text-sm">
            Loading graph renderer…
          </div>
        }
      >
        <NetworkGraph
          rootPubKey={normalizedViewAs}
          selectedPubKey={selectedUser ?? ""}
          centerRequest={centerRequest}
          isDefaultRoot={isDefaultRoot}
          graphVersion={status.version}
          ready={status.ready}
          leftPanelOpen={panelMode === "profile" || panelMode === "menu"}
          mobileSheetState={mobileSheetState}
          headerLeft={headerLeft}
          headerRight={headerRight}
          onSelectUser={onSelect}
          onViewAsUser={handleViewAs}
          onResetToDefault={resetToDefault}
          onClickBackground={closePanel}
          onLiveCardExpandedChange={setLiveCardExpanded}
        />
      </Suspense>

      {/* Google-Maps floating left card (desktop) / Iris-Maps draggable bottom sheet (mobile) */}
      {panelMode !== "none" && (
        <aside
          ref={sheetRef}
          onPointerDown={handleSheetPointerDown}
          aria-label={
            panelMode === "profile"
              ? "Profile details"
              : panelMode === "root"
                ? "Viewing as follow distances"
                : "Explore and dataset menu"
          }
          style={sheetDragY !== 0 ? { transform: `translateY(${Math.round(sheetDragY)}px)` } : undefined}
          className={`fixed z-30 flex flex-col bg-[#0d1220]/84 border-slate-600/55 backdrop-blur-2xl overflow-hidden inset-x-0 bottom-0 rounded-t-2xl border-t shadow-[0_-14px_40px_rgba(0,0,0,0.68)] pb-[env(safe-area-inset-bottom)] ${
            sheetDragging
              ? "transition-none select-none"
              : "transition-[transform,max-height] duration-200 ease-out"
          } ${
            sheetExpanded ? "max-h-[82dvh]" : "max-h-[44dvh]"
          } ${
            panelMode === "root"
              ? "md:hidden"
              : `md:inset-x-auto md:bottom-auto md:left-4 md:top-[4.5rem] md:w-[320px] xl:w-[348px] ${
                  liveCardExpanded ? "md:max-h-[calc(100dvh-17.25rem)]" : "md:max-h-[calc(100dvh-9.25rem)]"
                } md:rounded-2xl md:border md:shadow-2xl md:pb-0 md:!transform-none`
          }`}
        >
          {/* Mobile bottom-sheet grab handle (tap or drag up/down) */}
          <div
            data-sheet-handle="true"
            className="md:hidden shrink-0 pt-3 pb-2 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none"
            onClick={() => {
              if (suppressHandleClickRef.current) return;
              setSheetExpanded((v) => !v);
            }}
            role="button"
            tabIndex={0}
            aria-label={sheetExpanded ? "Collapse sheet" : "Expand sheet"}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setSheetExpanded((v) => !v);
              }
            }}
          >
            <span className="w-11 h-1.5 rounded-full bg-slate-400/65" />
          </div>

          {panelMode === "profile" ? (
            <div ref={sheetBodyRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <ProfileCard
                pubKey={activeProfilePubKey}
                currentUser={normalizedViewAs}
                isDefaultRoot={isDefaultRoot}
                graphVersion={status.version}
                ready={status.ready}
                embedded={true}
                onClose={closePanel}
                viewAsSelectedUser={viewAsSelectedUser}
                onResetToDefault={resetToDefault}
              />
            </div>
          ) : panelMode === "root" ? (
            renderViewingAsCardContent(closePanel)
          ) : (
            <>
              {/* Menu overlay header with Explore / Data & Stats tabs */}
              <div
                data-sheet-handle="true"
                className="shrink-0 flex items-center justify-between gap-2 px-4 pt-1.5 md:pt-3.5 pb-2.5 border-b border-slate-800/80"
              >
                <div className="flex items-center gap-1 p-0.5 rounded-full bg-slate-900/65 border border-slate-700/60 backdrop-blur-md">
                  <button
                    type="button"
                    onClick={() => setMenuTab("explore")}
                    className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer ${
                      menuTab === "explore"
                        ? "bg-violet-500/32 border-violet-400/55 text-white"
                        : "border-transparent text-slate-300 hover:text-white"
                    }`}
                  >
                    Explore
                  </button>
                  <button
                    type="button"
                    onClick={() => setMenuTab("data")}
                    className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer flex items-center gap-1.5 ${
                      menuTab === "data"
                        ? "bg-violet-500/32 border-violet-400/55 text-white"
                        : "border-transparent text-slate-300 hover:text-white"
                    }`}
                  >
                    <span>Data &amp; Stats</span>
                    {status.loading && (
                      <span className="loading loading-spinner loading-xs" />
                    )}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={closePanel}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
                  aria-label="Close menu"
                  title="Close (Esc)"
                >
                  <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                    <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                  </svg>
                </button>
              </div>

              <div ref={sheetBodyRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 flex flex-col gap-4">
                {menuTab === "explore" ? (
                  <Explore
                    pubKey={normalizedViewAs}
                    selectedPubKey={selectedUser ?? undefined}
                    isDefaultRoot={isDefaultRoot}
                    graphVersion={status.version}
                    ready={status.ready}
                    embedded={true}
                    onResetToDefault={resetToDefault}
                  />
                ) : (
                  <Stats status={status} embedded={true} />
                )}

                <footer className="pt-3 border-t border-slate-800/80 text-xs text-slate-400 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-3">
                    <a
                      href="https://github.com/mmalmi/nostr-social-graph"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-white transition-colors"
                    >
                      GitHub
                    </a>
                    <a
                      href="https://www.npmjs.com/package/nostr-social-graph"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-white transition-colors"
                    >
                      npm
                    </a>
                    <a
                      href="https://mmalmi.github.io/nostr-social-graph/docs/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-white transition-colors"
                    >
                      API Docs
                    </a>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    {status.ready
                      ? `${status.stats.users.toLocaleString()} users · ${status.stats.follows.toLocaleString()} follows`
                      : status.progressStage || "Loading…"}
                  </span>
                </footer>
              </div>
            </>
          )}
        </aside>
      )}

      {/* Desktop expandable "Viewing as" card (persists on right while browsing users in left ProfileCard!) */}
      {rootCardOpen && (
        <aside
          aria-label="Viewing as follow distances"
          className="hidden md:flex fixed z-30 right-4 top-[4.75rem] w-[332px] max-h-[calc(100dvh-16rem)] flex-col rounded-2xl bg-[#0d1220]/84 border border-slate-600/55 shadow-2xl backdrop-blur-2xl overflow-hidden"
        >
          {renderViewingAsCardContent(() => setRootCardOpen(false))}
        </aside>
      )}
    </div>
  );
};

export const App = () => (
  <Router basename={import.meta.env.BASE_URL}>
    <Routes>
      <Route path="/:selectedUser?" element={<Main />} />
    </Routes>
  </Router>
);
