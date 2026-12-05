import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { BrowserRouter as Router, Route, Routes, useParams, useNavigate, Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import SearchBox from "./ui/SearchBox";
import ProfileCard from "./cards/ProfileCard";
import Explore from "./cards/Explore";
import Stats from "./cards/Stats";
import { Avatar } from "./ui/Avatar";
import useLocalStorage from "./hooks/useLocalStorage";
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

  const normalizedViewAs = useMemo(
    () => (typeof viewAs === "string" && HEX_64.test(viewAs) ? viewAs.toLowerCase() : DEFAULT_SOCIAL_GRAPH_ROOT),
    [viewAs]
  );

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
      setViewAs(pubkey.toLowerCase());
    },
    [setViewAs]
  );

  const viewAsSelectedUser = useCallback(() => {
    if (selectedUser) {
      setViewAs(selectedUser);
    }
  }, [selectedUser, setViewAs]);

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 w-full max-w-6xl">
      {/* Header */}
      <header className="flex flex-row justify-between flex-wrap items-center gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-2xl font-bold tracking-tight">
            <Link to="/" className="hover:opacity-85">
              Nostr Social Graph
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

        <Link
          to={`/${nip19.npubEncode(normalizedViewAs)}`}
          className="flex items-center gap-2 rounded-full bg-base-100 border border-base-300/70 pl-1.5 pr-3 py-1 hover:bg-base-200 transition-colors"
          title="Current perspective root"
        >
          <Avatar
            width={32}
            pubKey={normalizedViewAs}
            name={rootProfile?.profile.name}
            picture={rootProfile?.profile.picture}
            distance={0}
            showBadge={true}
          />
          <span className="text-xs font-medium max-w-[140px] truncate">
            {rootProfile?.profile.name || `${normalizedViewAs.slice(0, 8)}…`}
          </span>
        </Link>
      </header>

      {/* Instant Profile Search */}
      <SearchBox onSelect={onSelect} profileCount={status.profileCount} />

      {/* Interactive 3D / 2D WebGL Network Graph Visualizer */}
      <Suspense
        fallback={
          <div className="h-[420px] sm:h-[500px] rounded-2xl bg-[#090b13] border border-base-300/60 flex items-center justify-center text-slate-400 text-sm">
            Loading 3D graph renderer…
          </div>
        }
      >
        <NetworkGraph
          rootPubKey={normalizedViewAs}
          selectedPubKey={activePubKey}
          graphVersion={status.version}
          ready={status.ready}
          onSelectUser={onSelect}
          onViewAsUser={handleViewAs}
        />
      </Suspense>

      {/* Cards Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 flex flex-col gap-6">
          <ProfileCard
            pubKey={activePubKey}
            currentUser={normalizedViewAs}
            graphVersion={status.version}
            ready={status.ready}
            viewAsSelectedUser={viewAsSelectedUser}
          />
          <Explore
            pubKey={normalizedViewAs}
            graphVersion={status.version}
            ready={status.ready}
          />
        </div>
        <div className="lg:col-span-5 flex flex-col gap-6">
          <Stats status={status} />
        </div>
      </div>

      {/* Footer */}
      <footer className="text-sm text-base-content/55 mt-2 pb-4 flex flex-row flex-wrap gap-4 items-center justify-between">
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
