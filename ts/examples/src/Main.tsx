import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserRouter as Router, Route, Routes, useParams, useNavigate } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import SearchBox from "./ui/SearchBox";
import ProfileCard from "./cards/ProfileCard";
import Explore from "./cards/Explore";
import Stats from "./cards/Stats";
import { Avatar } from "./ui/Avatar";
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

type PanelMode = "none" | "profile" | "menu";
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
  const [menuTab, setMenuTab] = useState<MenuTab>("explore");
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const sheetDragStartYRef = useRef<number | null>(null);

  // Open profile overlay automatically whenever a user route is selected; close if route cleared to /
  useEffect(() => {
    if (selectedUser) {
      setPanelMode("profile");
      setSheetExpanded(false);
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
      setPanelMode("profile");
      setSheetExpanded(false);
    },
    [navigate]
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
    const rootNpub = nip19.npubEncode(normalizedViewAs);
    if (panelMode === "profile" && selectedUser === normalizedViewAs) {
      closePanel();
    } else {
      navigate(`/${rootNpub}`);
      setPanelMode("profile");
      setSheetExpanded(false);
    }
  }, [normalizedViewAs, panelMode, selectedUser, closePanel, navigate]);

  const handleSheetTouchStart = useCallback((e: React.TouchEvent) => {
    sheetDragStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const handleSheetTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      const startY = sheetDragStartYRef.current;
      sheetDragStartYRef.current = null;
      if (startY === null) return;
      const endY = e.changedTouches[0]?.clientY ?? startY;
      const deltaY = endY - startY;
      if (deltaY > 40) {
        if (sheetExpanded) setSheetExpanded(false);
        else closePanel();
      } else if (deltaY < -36) {
        setSheetExpanded(true);
      }
    },
    [sheetExpanded, closePanel]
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
      onSelect={onSelect}
      profileCount={status.profileCount}
      menuOpen={panelMode === "menu"}
      onToggleMenu={toggleMenu}
    />
  );

  const headerRight = (
    <>
      <button
        type="button"
        onClick={handleRootAvatarClick}
        className="pointer-events-auto flex items-center gap-2 h-11 md:h-12 rounded-full bg-[#0e1322]/74 border border-slate-600/55 shadow-xl backdrop-blur-xl px-1.5 md:pl-1.5 md:pr-3 hover:bg-slate-800/75 hover:border-slate-500/70 transition-colors cursor-pointer"
        title={`Current perspective root: ${rootResolvedName.text}`}
        aria-label={`Current perspective root: ${rootResolvedName.text}`}
      >
        <Avatar
          width={32}
          pubKey={normalizedViewAs}
          name={rootResolvedName.text}
          picture={rootProfile?.profile.picture}
          distance={0}
          showBadge={true}
          showTooltip={false}
        />
        <span
          className={`hidden md:inline text-xs max-w-[120px] truncate ${
            rootResolvedName.isPlaceholder
              ? "italic font-normal text-slate-400"
              : "font-medium text-slate-100"
          }`}
        >
          {rootResolvedName.text}
        </span>
      </button>
      {!isDefaultRoot && (
        <button
          type="button"
          onClick={resetToDefault}
          className="pointer-events-auto h-9 px-3 rounded-full bg-[#0e1322]/74 border border-slate-600/55 hover:bg-violet-500/25 hover:border-violet-400/60 text-xs font-medium text-slate-200 hover:text-white shadow-xl backdrop-blur-xl transition-colors cursor-pointer"
          title="Reset perspective to default graph root"
        >
          Reset
        </button>
      )}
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
          isDefaultRoot={isDefaultRoot}
          graphVersion={status.version}
          ready={status.ready}
          leftPanelOpen={panelMode !== "none"}
          mobileSheetState={mobileSheetState}
          headerLeft={headerLeft}
          headerRight={headerRight}
          onSelectUser={onSelect}
          onViewAsUser={handleViewAs}
          onResetToDefault={resetToDefault}
          onClickBackground={closePanel}
        />
      </Suspense>

      {/* Google-Maps floating left card (desktop) / Iris-Maps bottom sheet (mobile) */}
      {panelMode !== "none" && (
        <aside
          aria-label={panelMode === "profile" ? "Profile details" : "Explore and dataset menu"}
          className={`fixed z-30 flex flex-col bg-[#0d1220]/84 border-slate-600/55 backdrop-blur-2xl overflow-hidden transition-[max-height] duration-200 inset-x-0 bottom-0 rounded-t-2xl border-t shadow-[0_-14px_40px_rgba(0,0,0,0.68)] pb-[env(safe-area-inset-bottom)] ${
            sheetExpanded ? "max-h-[82dvh]" : "max-h-[44dvh]"
          } md:inset-x-auto md:bottom-auto md:left-4 md:top-[4.75rem] md:w-[320px] xl:w-[348px] md:max-h-[calc(100dvh-6rem)] md:rounded-2xl md:border md:shadow-2xl md:pb-0`}
        >
          {/* Mobile bottom-sheet grab handle (tap or swipe up/down) */}
          <div
            className="md:hidden shrink-0 pt-2.5 pb-1.5 flex items-center justify-center cursor-pointer touch-none"
            onClick={() => setSheetExpanded((v) => !v)}
            onTouchStart={handleSheetTouchStart}
            onTouchEnd={handleSheetTouchEnd}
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
            <span className="w-10 h-1 rounded-full bg-slate-500/70" />
          </div>

          {panelMode === "profile" ? (
            <div className="flex-1 min-h-0 overflow-y-auto">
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
          ) : (
            <>
              {/* Menu overlay header with Explore / Data & Stats tabs */}
              <div className="shrink-0 flex items-center justify-between gap-2 px-4 pt-2 md:pt-3.5 pb-2.5 border-b border-slate-800/80">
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

              <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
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
