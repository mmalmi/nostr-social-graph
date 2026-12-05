import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserRouter as Router, Route, Routes, useParams, useNavigate, Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import SearchBox from "./ui/SearchBox";
import ProfileCard from "./cards/ProfileCard";
import Explore from "./cards/Explore";
import Stats from "./cards/Stats";
import { Avatar } from "./ui/Avatar";
import useLocalStorage from "./hooks/useLocalStorage";
import { formatDisplayName } from "./utils/coolName";
import {
  DEFAULT_SOCIAL_GRAPH_ROOT,
  LOCALSTORAGE_PUBLICKEY,
  graphClient,
} from "./worker/graphClient";
import type { GraphStatusSnapshot, ProfileSummary } from "./worker/protocol";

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

  const activePubKey = selectedUser ?? normalizedViewAs;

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
  // so users never land trapped in an empty 1-node void with nowhere to explore.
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

  const onSelect = useCallback(
    (pubkey: string) => {
      navigate(`/${nip19.npubEncode(pubkey)}`);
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
    navigate("/");
  }, [setViewAs, navigate]);

  const rootDisplayName = formatDisplayName(
    rootProfile?.profile.name,
    normalizedViewAs,
    rootProfile?.profile.nip05
  );

  return (
    <div className="flex flex-col gap-4 p-3 sm:p-5 w-full max-w-[1760px] mx-auto">
      {/* Compact Header + Search */}
      <header className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center justify-between lg:justify-start gap-3 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">
              <Link to="/" className="inline-flex items-center gap-2.5 hover:opacity-85">
                <img
                  src={`${import.meta.env.BASE_URL}favicon.svg`}
                  alt=""
                  className="w-7 h-7 sm:w-8 sm:h-8 shrink-0"
                />
                <span>Nostr Social Graph</span>
              </Link>
            </h1>
            {status.ready ? (
              <span className="badge badge-outline text-xs py-2.5 px-3 gap-1.5">
                <span className="inline-block w-2 h-2 rounded-full bg-emerald-400" />
                {status.stats.users.toLocaleString()} users · {status.stats.follows.toLocaleString()} follows
              </span>
            ) : (
              <span className="badge badge-ghost text-xs py-2.5 px-3 gap-1.5">
                <span className="loading loading-spinner loading-xs" />
                {status.progressStage || "Loading graph…"}
              </span>
            )}
          </div>

          <div className="flex lg:hidden items-center gap-1.5">
            <Link
              to={`/${nip19.npubEncode(normalizedViewAs)}`}
              className="flex items-center gap-2 rounded-full bg-base-100 border border-base-300/70 pl-1.5 pr-3 py-1 hover:bg-base-200 transition-colors"
              title="Current perspective root"
            >
              <Avatar
                width={28}
                pubKey={normalizedViewAs}
                name={rootDisplayName}
                picture={rootProfile?.profile.picture}
                distance={0}
                showBadge={true}
              />
              <span className="text-xs font-medium max-w-[120px] truncate">
                {rootDisplayName}
              </span>
            </Link>
            {!isDefaultRoot && (
              <button
                type="button"
                onClick={resetToDefault}
                className="btn btn-xs rounded-full btn-outline"
                title="Reset perspective to default graph root"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3 flex-1 lg:max-w-xl lg:justify-end">
          <div className="flex-1 min-w-0">
            <SearchBox onSelect={onSelect} profileCount={status.profileCount} />
          </div>

          <div className="hidden lg:flex items-center gap-2 shrink-0">
            <Link
              to={`/${nip19.npubEncode(normalizedViewAs)}`}
              className="flex items-center gap-2 rounded-full bg-base-100 border border-base-300/70 pl-1.5 pr-3 py-1 hover:bg-base-200 transition-colors"
              title="Current perspective root"
            >
              <Avatar
                width={32}
                pubKey={normalizedViewAs}
                name={rootDisplayName}
                picture={rootProfile?.profile.picture}
                distance={0}
                showBadge={true}
              />
              <span className="text-xs font-medium max-w-[140px] truncate">
                {rootDisplayName}
              </span>
            </Link>
            {!isDefaultRoot && (
              <button
                type="button"
                onClick={resetToDefault}
                className="btn btn-sm rounded-full btn-outline"
                title="Reset perspective to default graph root"
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Responsive Workspace: 1-col mobile, 2-col desktop (lg), 3-col wide screen (2xl) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 xl:gap-5 items-start">
        {/* Main Interactive Graph Canvas (Left 8/12 on lg, Center 6/12 on 2xl) */}
        <div className="col-span-1 lg:col-span-8 lg:row-span-2 2xl:col-span-6 2xl:col-start-4 2xl:row-start-1 2xl:row-span-2 lg:sticky lg:top-4">
          <Suspense
            fallback={
              <div className="h-[460px] sm:h-[520px] lg:h-[calc(100vh-112px)] lg:min-h-[580px] rounded-2xl bg-[#090b13] border border-base-300/60 flex items-center justify-center text-slate-400 text-sm">
                Loading graph renderer…
              </div>
            }
          >
            <NetworkGraph
              rootPubKey={normalizedViewAs}
              selectedPubKey={activePubKey}
              isDefaultRoot={isDefaultRoot}
              graphVersion={status.version}
              ready={status.ready}
              fillHeight={true}
              onSelectUser={onSelect}
              onViewAsUser={handleViewAs}
              onResetToDefault={resetToDefault}
            />
          </Suspense>
        </div>

        {/* Active User Profile Card (Right 4/12 on lg, Right 3/12 on 2xl) */}
        <div className="col-span-1 lg:col-span-4 2xl:col-span-3 2xl:col-start-10 2xl:row-start-1 2xl:row-span-2">
          <ProfileCard
            pubKey={activePubKey}
            currentUser={normalizedViewAs}
            isDefaultRoot={isDefaultRoot}
            graphVersion={status.version}
            ready={status.ready}
            viewAsSelectedUser={viewAsSelectedUser}
            onResetToDefault={resetToDefault}
          />
        </div>

        {/* Explore & Dataset Controls (Below ProfileCard on lg, Left 3/12 on 2xl) */}
        <div className="col-span-1 lg:col-span-4 lg:col-start-9 2xl:col-span-3 2xl:col-start-1 2xl:row-start-1 2xl:row-span-2 flex flex-col gap-4">
          <Explore
            pubKey={normalizedViewAs}
            selectedPubKey={activePubKey}
            isDefaultRoot={isDefaultRoot}
            graphVersion={status.version}
            ready={status.ready}
            onResetToDefault={resetToDefault}
          />
          <Stats status={status} />
        </div>
      </div>

      {/* Footer */}
      <footer className="text-sm text-base-content/55 mt-1 pb-4 flex flex-row flex-wrap gap-4 items-center justify-between">
        <div className="flex flex-row gap-4">
          <a
            href="https://github.com/mmalmi/nostr-social-graph"
            target="_blank"
            rel="noopener noreferrer"
            className="link link-hover"
          >
            GitHub
          </a>
          <a
            href="https://www.npmjs.com/package/nostr-social-graph"
            target="_blank"
            rel="noopener noreferrer"
            className="link link-hover"
          >
            npm
          </a>
          <a
            href="https://mmalmi.github.io/nostr-social-graph/docs/"
            target="_blank"
            rel="noopener noreferrer"
            className="link link-hover"
          >
            API Docs
          </a>
        </div>
        <span className="text-xs opacity-70">
          CSR Web Worker engine · Signed Hashtree snapshots
        </span>
      </footer>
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
