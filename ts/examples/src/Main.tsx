import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BrowserRouter as Router,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";
import SearchBox from "./ui/SearchBox";
import ProfileCard from "./cards/ProfileCard";
import ThreadCard from "./cards/ThreadCard";
import Explore from "./cards/Explore";
import Stats from "./cards/Stats";
import { SettingsPanel } from "./cards/SettingsPanel";
import { AboutPanel } from "./cards/AboutPanel";
import { Avatar } from "./ui/Avatar";
import { UserName } from "./ui/UserName";
import { SignInModal, type SignInModalMode } from "./ui/SignInModal";
import useLocalStorage from "./hooks/useLocalStorage";
import {
  decodeCardRoute,
  encodeProfileRoutePath,
  encodeThreadRoutePath,
  getKnownEvent,
  primeKnownEvent,
  syncCardRouteStack,
  type CardRoute,
} from "./utils/cardRouteStack";
import { resolveDisplayName } from "./utils/coolName";
import {
  applyFollowDeltasToContactsDraft,
  authStore,
  canWriteAccount,
  resolvePostSignInViewAs,
  signAccountEvent,
  useAuth,
  type GraphAccount,
} from "./utils/auth";
import {
  emitLocalPostedNote,
  fetchLatestContactsEvent,
  fetchUserLiveFromRelays,
  publishSignedEvent,
} from "./utils/liveNostr";
import {
  buildReactionEventDraft,
  buildReplyEventDraft,
  buildRepostEventDraft,
} from "./utils/noteParser";
import { settingsStore, useAppSettings } from "./utils/settings";
import {
  computeMobileSheetMetrics,
  computeMobileSheetVisual,
  resolveMobileSheetDetent,
} from "./utils/mobileSheet";
import { useLiveNetworkStatus } from "./utils/liveNetworkStatus";
import {
  DEFAULT_SOCIAL_GRAPH_ROOT,
  LOCALSTORAGE_PUBLICKEY,
  graphClient,
} from "./worker/graphClient";
import type { GraphStatusSnapshot, ProfileSummary } from "./worker/protocol";
import type { MobileSheetState } from "./cards/NetworkGraph";
import type { FocusedPostRequest } from "./ui/UserPostsFeed";

const NetworkGraph = lazy(() => import("./cards/NetworkGraph"));

const HEX_64 = /^[0-9a-f]{64}$/i;

type PanelMode = "none" | "card" | "menu" | "root";
type MenuPage = "root" | "account" | "network" | "graph" | "data" | "about";

const MENU_PAGE_TITLES: Record<Exclude<MenuPage, "root">, string> = {
  account: "Account",
  network: "Network & Relays",
  graph: "Social Graph",
  data: "Data",
  about: "About",
};

function extractFollowedSetFromEvent(event: NostrEvent | null): Set<string> {
  const out = new Set<string>();
  if (!event || !Array.isArray(event.tags)) return out;
  for (const tag of event.tags) {
    if (tag[0] === "p" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
      out.add(tag[1].toLowerCase());
    }
  }
  return out;
}

const Main = () => {
  const { selectedUser: paramSelectedUser } = useParams();
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const auth = useAuth();
  const appSettings = useAppSettings();
  const liveNet = useLiveNetworkStatus();
  const signedInAccount = auth.activeAccount;
  const signedInPubKey = signedInAccount?.pubkey ?? null;
  const canWrite = canWriteAccount(signedInAccount, auth.extensionPending);

  const [viewAs, setViewAs] = useLocalStorage(LOCALSTORAGE_PUBLICKEY, DEFAULT_SOCIAL_GRAPH_ROOT);
  const [status, setStatus] = useState<GraphStatusSnapshot>(() => graphClient.getStatus());
  const [rootProfile, setRootProfile] = useState<ProfileSummary | null>(null);
  const [signInModalOpen, setSignInModalOpen] = useState(false);
  const [signInModalMode, setSignInModalMode] = useState<SignInModalMode | undefined>(undefined);
  const [viewerFollowedSet, setViewerFollowedSet] = useState<Set<string>>(() => new Set());
  const [followError, setFollowError] = useState<string | null>(null);
  const viewerContactsEventRef = useRef<NostrEvent | null>(null);
  const viewerFollowedSetRef = useRef<Set<string>>(new Set());
  const pendingFollowOpsRef = useRef<Map<string, boolean>>(new Map());
  const localFollowBaseRef = useRef<string[]>([]);
  const contactsFetchPromiseRef = useRef<Promise<NostrEvent | null> | null>(null);
  const lastLocalContactTsRef = useRef(0);
  const followPublishInFlightRef = useRef(false);
  const manualViewAsRef = useRef(false);
  const viewAsRef = useRef(DEFAULT_SOCIAL_GRAPH_ROOT);

  const normalizedViewAs = useMemo(
    () => (typeof viewAs === "string" && HEX_64.test(viewAs) ? viewAs.toLowerCase() : DEFAULT_SOCIAL_GRAPH_ROOT),
    [viewAs]
  );
  viewAsRef.current = normalizedViewAs;

  const signedInHasFollows = viewerFollowedSet.size > 0;
  const homeRoot =
    signedInPubKey && signedInHasFollows ? signedInPubKey : DEFAULT_SOCIAL_GRAPH_ROOT;
  const isHomeRoot = normalizedViewAs === homeRoot;

  const activeCardRoute = useMemo(
    () => decodeCardRoute(paramSelectedUser),
    [paramSelectedUser]
  );
  const selectedUser = activeCardRoute?.kind === "profile" ? activeCardRoute.pubKey : null;
  const [threadAuthorsById, setThreadAuthorsById] = useState<Record<string, string>>({});
  const activeGraphSelectedPubKey = useMemo(() => {
    if (selectedUser) return selectedUser;
    if (activeCardRoute?.kind === "thread") {
      return (
        threadAuthorsById[activeCardRoute.eventId] ??
        activeCardRoute.authorHint ??
        getKnownEvent(activeCardRoute.eventId)?.pubkey?.toLowerCase() ??
        null
      );
    }
    return null;
  }, [selectedUser, activeCardRoute, threadAuthorsById]);

  const [cardStack, setCardStack] = useState<CardRoute[]>(() =>
    activeCardRoute ? [activeCardRoute] : []
  );
  const renderedCardStack = useMemo(
    () => (activeCardRoute ? syncCardRouteStack(cardStack, activeCardRoute) : cardStack),
    [cardStack, activeCardRoute]
  );
  const [panelMode, setPanelMode] = useState<PanelMode>(() => (activeCardRoute ? "card" : "none"));
  const [canGoBackInCard, setCanGoBackInCard] = useState(false);
  const historyTrailRef = useRef<{ locationKey: string; routeKey: string | null }[]>([
    { locationKey: location.key, routeKey: activeCardRoute?.key ?? null },
  ]);
  const historyCursorRef = useRef(0);
  const scrollContainersRef = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const scrollContainerRefCallbacksRef = useRef<
    Map<string, (node: HTMLDivElement | null) => void>
  >(new Map());
  const scrollByLocationKeyRef = useRef<Map<string, number>>(new Map());
  const scrollByRouteKeyRef = useRef<Map<string, number>>(new Map());
  const activeCardKeyRef = useRef<string | null>(activeCardRoute?.key ?? null);
  const activeLocationKeyRef = useRef<string>(location.key);
  activeCardKeyRef.current = activeCardRoute?.key ?? null;
  activeLocationKeyRef.current = location.key;

  const rememberScrollTop = useCallback((locKey: string, routeKey: string, top: number) => {
    const safeTop = Math.max(0, Math.round(top));
    const locMap = scrollByLocationKeyRef.current;
    if (locMap.size >= 40 && !locMap.has(locKey)) {
      const oldest = locMap.keys().next().value;
      if (oldest !== undefined) locMap.delete(oldest);
    }
    locMap.set(locKey, safeTop);

    const routeMap = scrollByRouteKeyRef.current;
    if (routeMap.size >= 40 && !routeMap.has(routeKey)) {
      const oldest = routeMap.keys().next().value;
      if (oldest !== undefined) routeMap.delete(oldest);
    }
    routeMap.set(routeKey, safeTop);
  }, []);

  const captureActiveCardScroll = useCallback(() => {
    const routeKey = activeCardKeyRef.current;
    if (!routeKey) return;
    const el = scrollContainersRef.current.get(routeKey);
    if (el) {
      rememberScrollTop(activeLocationKeyRef.current, routeKey, el.scrollTop);
    }
  }, [rememberScrollTop]);

  const getCardScrollRef = useCallback((entryKey: string) => {
    let cb = scrollContainerRefCallbacksRef.current.get(entryKey);
    if (!cb) {
      cb = (node: HTMLDivElement | null) => {
        if (node) {
          scrollContainersRef.current.set(entryKey, node);
          if (activeCardKeyRef.current === entryKey) {
            sheetBodyRef.current = node;
          }
        } else {
          scrollContainersRef.current.delete(entryKey);
        }
      };
      scrollContainerRefCallbacksRef.current.set(entryKey, cb);
    }
    return cb;
  }, []);
  const [rootCardOpen, setRootCardOpen] = useState(false);
  const [liveCardExpanded, setLiveCardExpanded] = useState<boolean>(
    () =>
      typeof window !== "undefined" && window.innerWidth < 768
        ? false
        : (appSettings.liveFeedOpen ?? true)
  );
  const [centerRequest, setCenterRequest] = useState<{ pubKey: string; seq: number } | null>(null);
  const centerSeqRef = useRef(0);
  const [focusedPost, setFocusedPost] = useState<FocusedPostRequest | null>(null);
  const focusPostSeqRef = useRef(0);
  const [menuPage, setMenuPage] = useState<MenuPage>("root");
  const [viewportSize, setViewportSize] = useState<{ isMobile: boolean; height: number }>(() => ({
    isMobile: typeof window !== "undefined" ? window.innerWidth < 768 : false,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  }));
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const [sheetDragHeight, setSheetDragHeight] = useState<number | null>(null);
  const [sheetDragging, setSheetDragging] = useState(false);
  const [sheetClosing, setSheetClosing] = useState(false);
  const [sheetEntered, setSheetEntered] = useState(false);
  const sheetRef = useRef<HTMLElement | null>(null);
  const sheetBodyRef = useRef<HTMLDivElement | null>(null);
  const suppressHandleClickRef = useRef(false);
  const sheetCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewport = () => {
      const nextHeight = window.visualViewport?.height ?? window.innerHeight;
      setViewportSize({
        isMobile: window.innerWidth < 768,
        height: Math.round(nextHeight),
      });
    };
    window.addEventListener("resize", syncViewport);
    window.visualViewport?.addEventListener("resize", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      window.visualViewport?.removeEventListener("resize", syncViewport);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (sheetCloseTimerRef.current !== null) {
        clearTimeout(sheetCloseTimerRef.current);
      }
    };
  }, []);

  const sheetMetrics = useMemo(
    () => computeMobileSheetMetrics(viewportSize.height),
    [viewportSize.height]
  );

  const cancelPendingSheetClose = useCallback(() => {
    if (sheetCloseTimerRef.current !== null) {
      clearTimeout(sheetCloseTimerRef.current);
      sheetCloseTimerRef.current = null;
    }
    setSheetClosing(false);
  }, []);

  // Open shared profile/thread card automatically whenever a profile or thread route is active
  useLayoutEffect(() => {
    if (activeCardRoute) {
      cancelPendingSheetClose();
      setSheetDragHeight(null);
      setSheetDragging(false);
      setCardStack((prev) => syncCardRouteStack(prev, activeCardRoute));
      setPanelMode((prev) => {
        if (prev !== "card") setSheetExpanded(false);
        return "card";
      });
    } else {
      setPanelMode((prev) => (prev === "card" ? "none" : prev));
      if (typeof document !== "undefined") {
        document.title = "Nostr Social Graph";
      }
    }
  }, [activeCardRoute, cancelPendingSheetClose]);

  // Track in-app navigation trail so the card Back button reliably returns to the previous card
  useLayoutEffect(() => {
    const routeKey = activeCardRoute?.key ?? null;
    const locKey = location.key;
    const trail = historyTrailRef.current;
    let cursor = historyCursorRef.current;
    const currentEntry = trail[cursor];

    if (currentEntry && currentEntry.locationKey === locKey) {
      currentEntry.routeKey = routeKey;
    } else if (navigationType === "PUSH") {
      trail.splice(cursor + 1);
      trail.push({ locationKey: locKey, routeKey });
      cursor = trail.length - 1;
    } else if (navigationType === "REPLACE") {
      trail[cursor] = { locationKey: locKey, routeKey };
    } else if (navigationType === "POP") {
      const foundIdx = trail.findIndex((item) => item.locationKey === locKey);
      if (foundIdx >= 0) {
        cursor = foundIdx;
        trail[cursor]!.routeKey = routeKey;
      } else {
        trail.splice(0, trail.length, { locationKey: locKey, routeKey });
        cursor = 0;
      }
    }

    historyCursorRef.current = cursor;
    setCanGoBackInCard(cursor > 0 && trail[cursor - 1]?.routeKey !== null);
  }, [location.key, activeCardRoute?.key, navigationType]);

  // Continuously persist the active card's scroll offset & restore exact scrollTop on POP (Back/Forward)
  useLayoutEffect(() => {
    if (panelMode !== "card" || !activeCardRoute) return;
    const routeKey = activeCardRoute.key;
    const locKey = location.key;
    const el = scrollContainersRef.current.get(routeKey);
    if (!el) return;
    sheetBodyRef.current = el;

    let userScrolled = false;
    let restoring = false;
    let rafId = 0;
    let rafId2 = 0;

    if (navigationType === "POP") {
      const saved =
        scrollByLocationKeyRef.current.get(locKey) ??
        scrollByRouteKeyRef.current.get(routeKey) ??
        0;
      restoring = saved > 0;
      el.scrollTop = saved;
      rafId = requestAnimationFrame(() => {
        if (!userScrolled && Math.abs(el.scrollTop - saved) > 1) {
          el.scrollTop = saved;
        }
        rafId2 = requestAnimationFrame(() => {
          if (!userScrolled && Math.abs(el.scrollTop - saved) > 1) {
            el.scrollTop = saved;
          }
          restoring = false;
        });
      });
    } else if (navigationType === "PUSH") {
      el.scrollTop = 0;
      rememberScrollTop(locKey, routeKey, 0);
    }

    const markUserInput = () => {
      userScrolled = true;
      restoring = false;
    };
    const onScroll = () => {
      if (restoring) return;
      rememberScrollTop(locKey, routeKey, el.scrollTop);
    };
    el.addEventListener("wheel", markUserInput, { passive: true });
    el.addEventListener("touchstart", markUserInput, { passive: true });
    el.addEventListener("pointerdown", markUserInput, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (rafId2) cancelAnimationFrame(rafId2);
      el.removeEventListener("wheel", markUserInput);
      el.removeEventListener("touchstart", markUserInput);
      el.removeEventListener("pointerdown", markUserInput);
      el.removeEventListener("scroll", onScroll);
    };
  }, [panelMode, activeCardRoute?.key, location.key, navigationType, rememberScrollTop]);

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
    void graphClient.setIncludeOvermuted(appSettings.showOvermuted);
  }, [status.ready, appSettings.showOvermuted]);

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

  // Clear follow error whenever switching inspected user or account
  useEffect(() => {
    setFollowError(null);
  }, [selectedUser, signedInPubKey]);

  // Hydrate signed-in user's contacts (from local graph + background relays) and apply viewAs rule:
  // if signed-in user has follows, switch viewAs to them unless manually viewing another user;
  // if signed-in user has 0 follows, keep the default "View as" root so the graph stays populated.
  useEffect(() => {
    viewerContactsEventRef.current = null;
    pendingFollowOpsRef.current.clear();
    localFollowBaseRef.current = [];
    contactsFetchPromiseRef.current = null;
    lastLocalContactTsRef.current = 0;

    if (!signedInPubKey) {
      viewerFollowedSetRef.current = new Set();
      setViewerFollowedSet(new Set());
      return;
    }

    let cancelled = false;

    const applyPendingToSet = (base: Iterable<string>): Set<string> => {
      const merged = new Set<string>(base);
      for (const [pk, shouldFollow] of pendingFollowOpsRef.current) {
        if (shouldFollow) merged.add(pk);
        else merged.delete(pk);
      }
      return merged;
    };

    const hydrateLocal = async () => {
      if (!status.ready) return;
      try {
        const localFollows = await graphClient.getFollowingPubKeys(signedInPubKey);
        if (cancelled) return;
        localFollowBaseRef.current = localFollows;
        const nextSet = applyPendingToSet(localFollows);
        viewerFollowedSetRef.current = nextSet;
        setViewerFollowedSet(nextSet);
        const nextView = resolvePostSignInViewAs({
          signedInPubkey: signedInPubKey,
          signedInFollowCount: nextSet.size,
          currentViewAs: viewAsRef.current,
          defaultRoot: DEFAULT_SOCIAL_GRAPH_ROOT,
          manualViewAs: manualViewAsRef.current,
        });
        if (nextView !== viewAsRef.current) {
          setViewAs(nextView);
        }
      } catch {
        // Ignore transient worker errors
      }
    };
    void hydrateLocal();

    const stopLiveUser = fetchUserLiveFromRelays(
      signedInPubKey,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: (event) => {
          if (event.kind === 3 && event.created_at <= lastLocalContactTsRef.current) return;
          void graphClient.applyEvents([event]);
        },
      },
      { force: true }
    );

    const contactsPromise = fetchLatestContactsEvent(signedInPubKey, { timeoutMs: 5_000 });
    contactsFetchPromiseRef.current = contactsPromise;

    void contactsPromise.then(async (ev) => {
      if (cancelled || !ev) return;
      if (
        viewerContactsEventRef.current &&
        viewerContactsEventRef.current.created_at >= ev.created_at
      ) {
        return;
      }
      viewerContactsEventRef.current = ev;
      const baseFollowed = extractFollowedSetFromEvent(ev);
      const mergedFollowed = applyPendingToSet(baseFollowed);
      viewerFollowedSetRef.current = mergedFollowed;
      setViewerFollowedSet(mergedFollowed);

      if (status.ready) {
        const effectiveDraft =
          pendingFollowOpsRef.current.size > 0
            ? applyFollowDeltasToContactsDraft(
                ev,
                pendingFollowOpsRef.current,
                Math.max(Math.floor(Date.now() / 1000), lastLocalContactTsRef.current + 1)
              )
            : { created_at: ev.created_at, tags: ev.tags };
        lastLocalContactTsRef.current = Math.max(
          lastLocalContactTsRef.current,
          effectiveDraft.created_at
        );
        await graphClient.applyEvents([
          {
            kind: 3,
            pubkey: ev.pubkey.toLowerCase(),
            created_at: effectiveDraft.created_at,
            tags: effectiveDraft.tags,
          },
        ]);
      }
      if (cancelled) return;
      const nextView = resolvePostSignInViewAs({
        signedInPubkey: signedInPubKey,
        signedInFollowCount: mergedFollowed.size,
        currentViewAs: viewAsRef.current,
        defaultRoot: DEFAULT_SOCIAL_GRAPH_ROOT,
        manualViewAs: manualViewAsRef.current,
      });
      if (nextView !== viewAsRef.current) {
        setViewAs(nextView);
      }
    });

    return () => {
      cancelled = true;
      stopLiveUser();
    };
  }, [signedInPubKey, status.ready, setViewAs]);

  // Always refresh the active "View as" root's recent kind 0 & kind 3 follow list from Nostr relays
  useEffect(() => {
    if (!status.ready) return;
    if (!settingsStore.getState().relayGraphUpdates) return;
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
      const normalized = pubkey.toLowerCase();
      captureActiveCardScroll();
      setFocusedPost(null);
      navigate(encodeProfileRoutePath(normalized));
      if (selectedUser === normalized) {
        setPanelMode((prev) => {
          if (prev !== "card") setSheetExpanded(false);
          return "card";
        });
      }
    },
    [captureActiveCardScroll, navigate, selectedUser]
  );

  const handleOpenThread = useCallback(
    (event: NostrEvent) => {
      captureActiveCardScroll();
      primeKnownEvent(event);
      const id = event.id.toLowerCase();
      const author = event.pubkey.toLowerCase();
      setThreadAuthorsById((prev) => (prev[id] === author ? prev : { ...prev, [id]: author }));
      setFocusedPost(null);
      navigate(encodeThreadRoutePath(event));
      setPanelMode("card");
    },
    [captureActiveCardScroll, navigate]
  );

  const handleCardBack = useCallback(() => {
    captureActiveCardScroll();
    if (canGoBackInCard) {
      navigate(-1);
      return;
    }
    if (activeCardRoute?.kind === "thread") {
      const fallbackAuthor =
        threadAuthorsById[activeCardRoute.eventId] ?? activeCardRoute.authorHint;
      if (fallbackAuthor) {
        navigate(encodeProfileRoutePath(fallbackAuthor), { replace: true });
        return;
      }
    }
    navigate("/");
  }, [captureActiveCardScroll, canGoBackInCard, navigate, activeCardRoute, threadAuthorsById]);

  const handleThreadAuthorResolved = useCallback((eventId: string, pubKey: string) => {
    const id = eventId.toLowerCase();
    const pk = pubKey.toLowerCase();
    setThreadAuthorsById((prev) => (prev[id] === pk ? prev : { ...prev, [id]: pk }));
  }, []);

  const handleFocusLivePost = useCallback(
    (focus: { pubKey: string; eventId?: string; event?: NostrEvent }) => {
      captureActiveCardScroll();
      const normalized = focus.pubKey.toLowerCase();
      if (focus.event) {
        primeKnownEvent(focus.event);
      }
      if (focus.eventId) {
        const eid = focus.eventId.toLowerCase();
        setThreadAuthorsById((prev) =>
          prev[eid] === normalized ? prev : { ...prev, [eid]: normalized }
        );
        setFocusedPost(null);
        navigate(
          encodeThreadRoutePath({
            id: eid,
            pubkey: normalized,
            kind: focus.event?.kind ?? 1,
          })
        );
        setPanelMode("card");
        setSheetExpanded(true);
        return;
      }
      setFocusedPost({
        pubKey: normalized,
        eventId: focus.eventId,
        event: focus.event,
        seq: ++focusPostSeqRef.current,
      });
      navigate(encodeProfileRoutePath(normalized));
      setPanelMode("card");
      setSheetExpanded(true);
    },
    [captureActiveCardScroll, navigate]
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

  const resetToDefault = useCallback(() => {
    manualViewAsRef.current = false;
    setViewAs(homeRoot);
    setFocusedPost(null);
    setPanelMode("none");
    setSheetExpanded(false);
    navigate("/");
  }, [homeRoot, setViewAs, navigate]);

  const openSignInModal = useCallback((mode?: SignInModalMode) => {
    setSignInModalMode(mode);
    setSignInModalOpen(true);
  }, []);

  const handleSignedIn = useCallback((_account: GraphAccount) => {
    manualViewAsRef.current = false;
    setFollowError(null);
  }, []);

  const handleSignedOutCleanup = useCallback(
    (pubkey: string) => {
      if (viewAsRef.current === pubkey.toLowerCase()) {
        manualViewAsRef.current = false;
        setViewAs(DEFAULT_SOCIAL_GRAPH_ROOT);
      }
      setFollowError(null);
    },
    [setViewAs]
  );

  const handleSignOutPrompt = useCallback(
    (account: GraphAccount) => {
      const msg = account.nsec
        ? "Sign out of this profile on this device? Make sure you have backed up your secret key (nsec) first."
        : "Sign out of this profile on this device?";
      if (!window.confirm(msg)) return;
      authStore.signOut(account.pubkey);
      handleSignedOutCleanup(account.pubkey);
    },
    [handleSignedOutCleanup]
  );

  const flushBackgroundFollowPublish = useCallback(async (account: GraphAccount) => {
    if (followPublishInFlightRef.current) return;
    followPublishInFlightRef.current = true;
    try {
      while (pendingFollowOpsRef.current.size > 0) {
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        // If user already has existing follows in the local graph and the background kind 3 fetch
        // hasn't settled yet, wait silently in the background so relay hints & petnames are preserved
        // before publishing — never blocking the UI or local graph update.
        let baseEvent: { tags: readonly string[][]; content?: string; created_at?: number } | null =
          viewerContactsEventRef.current;
        if (!baseEvent && localFollowBaseRef.current.length > 0 && contactsFetchPromiseRef.current) {
          const fetched = await contactsFetchPromiseRef.current.catch(() => null);
          if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;
          if (fetched) {
            viewerContactsEventRef.current = fetched;
            baseEvent = fetched;
          }
        }
        if (!baseEvent && localFollowBaseRef.current.length > 0) {
          baseEvent = {
            tags: localFollowBaseRef.current.map((pk) => ["p", pk]),
            content: "",
            created_at: Math.max(0, lastLocalContactTsRef.current - 1),
          };
        }

        const opsSnapshot = new Map(pendingFollowOpsRef.current);
        if (opsSnapshot.size === 0) break;

        const draft = applyFollowDeltasToContactsDraft(
          baseEvent,
          opsSnapshot,
          Math.max(Math.floor(Date.now() / 1000), lastLocalContactTsRef.current)
        );
        const signed = await signAccountEvent(account, draft);
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        viewerContactsEventRef.current = signed;
        lastLocalContactTsRef.current = Math.max(lastLocalContactTsRef.current, signed.created_at);

        // Clear only operations that haven't been superseded by a newer click during signing
        for (const [pk, val] of opsSnapshot) {
          if (pendingFollowOpsRef.current.get(pk) === val) {
            pendingFollowOpsRef.current.delete(pk);
          }
        }

        // Fire-and-forget relay publish: never block UI or graph waiting for relays
        void publishSignedEvent(signed).catch(() => {});
      }
    } catch (err) {
      // Revert optimistic state only if local signing itself failed or was rejected
      if (authStore.getSnapshot().activeAccount?.pubkey === account.pubkey) {
        pendingFollowOpsRef.current.clear();
        const fallbackSet = viewerContactsEventRef.current
          ? extractFollowedSetFromEvent(viewerContactsEventRef.current)
          : new Set(localFollowBaseRef.current);
        viewerFollowedSetRef.current = fallbackSet;
        setViewerFollowedSet(fallbackSet);
        const revertTs = Math.max(Math.floor(Date.now() / 1000), lastLocalContactTsRef.current + 1);
        lastLocalContactTsRef.current = revertTs;
        void graphClient.applyEvents(
          [
            {
              kind: 3,
              pubkey: account.pubkey,
              created_at: revertTs,
              tags: viewerContactsEventRef.current
                ? viewerContactsEventRef.current.tags
                : Array.from(fallbackSet, (pk) => ["p", pk]),
            },
          ],
          true
        );
        setFollowError(err instanceof Error ? err.message : "Could not sign follow update.");
      }
    } finally {
      followPublishInFlightRef.current = false;
      if (
        pendingFollowOpsRef.current.size > 0 &&
        authStore.getSnapshot().activeAccount?.pubkey === account.pubkey
      ) {
        void flushBackgroundFollowPublish(account);
      }
    }
  }, []);

  const handleToggleFollow = useCallback(
    (targetPubKey: string, shouldFollow: boolean) => {
      if (!signedInAccount || !canWrite) return;
      const target = targetPubKey.toLowerCase();
      if (target === signedInAccount.pubkey) return;

      setFollowError(null);

      // 1. Optimistically update Follow/Following UI state synchronously (zero spinner)
      const nextSet = new Set(viewerFollowedSetRef.current);
      if (shouldFollow) nextSet.add(target);
      else nextSet.delete(target);
      viewerFollowedSetRef.current = nextSet;
      setViewerFollowedSet(nextSet);
      pendingFollowOpsRef.current.set(target, shouldFollow);

      // 2. Immediately apply updated kind 3 follow list to the local social graph
      const optimisticTs = Math.max(
        Math.floor(Date.now() / 1000),
        (viewerContactsEventRef.current?.created_at ?? 0) + 1,
        lastLocalContactTsRef.current + 1
      );
      lastLocalContactTsRef.current = optimisticTs;

      const optimisticTags = viewerContactsEventRef.current
        ? applyFollowDeltasToContactsDraft(
            viewerContactsEventRef.current,
            pendingFollowOpsRef.current,
            optimisticTs
          ).tags
        : Array.from(nextSet, (pk) => ["p", pk]);

      void graphClient.applyEvents(
        [
          {
            kind: 3,
            pubkey: signedInAccount.pubkey,
            created_at: optimisticTs,
            tags: optimisticTags,
          },
        ],
        true
      );

      // 3. Sign & broadcast to relays strictly in the background
      void flushBackgroundFollowPublish(signedInAccount);
    },
    [signedInAccount, canWrite, flushBackgroundFollowPublish]
  );

  const handlePostLiveNote = useCallback(
    async (
      content: string
    ): Promise<{ eventId: string; irisUrl: string; event: NostrEvent } | null> => {
      if (!signedInAccount || !canWrite) return null;
      const trimmed = content.trim();
      if (!trimmed) return null;
      const draft = {
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags: [] as string[][],
        content: trimmed,
      };
      const signed = await signAccountEvent(signedInAccount, draft);
      emitLocalPostedNote(signed);
      // Fire-and-forget relay publish: never wait for relays
      void publishSignedEvent(signed).catch(() => {});
      const noteBech32 = nip19.noteEncode(signed.id);
      return {
        eventId: signed.id,
        irisUrl: `https://social.iris.to/${noteBech32}`,
        event: signed,
      };
    },
    [signedInAccount, canWrite]
  );

  const handleLikePost = useCallback(
    async (
      target: NostrEvent,
      content = "+",
      emojiTag?: string[]
    ): Promise<NostrEvent | null> => {
      if (!signedInAccount || !canWrite) return null;
      const draft = buildReactionEventDraft(target, content, undefined, emojiTag);
      const signed = await signAccountEvent(signedInAccount, draft);
      void publishSignedEvent(signed).catch(() => {});
      return signed;
    },
    [signedInAccount, canWrite]
  );

  const handleRepostPost = useCallback(
    async (target: NostrEvent): Promise<NostrEvent | null> => {
      if (!signedInAccount || !canWrite) return null;
      const draft = buildRepostEventDraft(target);
      const signed = await signAccountEvent(signedInAccount, draft);
      void publishSignedEvent(signed).catch(() => {});
      return signed;
    },
    [signedInAccount, canWrite]
  );

  const handleReplyPost = useCallback(
    async (target: NostrEvent, content: string): Promise<NostrEvent | null> => {
      if (!signedInAccount || !canWrite) return null;
      const trimmed = content.trim();
      if (!trimmed) return null;
      const draft = buildReplyEventDraft(target, trimmed, signedInAccount.pubkey);
      const signed = await signAccountEvent(signedInAccount, draft);
      emitLocalPostedNote(signed);
      void publishSignedEvent(signed).catch(() => {});
      return signed;
    },
    [signedInAccount, canWrite]
  );

  const closePanel = useCallback(() => {
    cancelPendingSheetClose();
    setSheetDragHeight(null);
    setSheetDragging(false);
    setFocusedPost(null);
    setPanelMode("none");
    setSheetExpanded(false);
    if (paramSelectedUser) {
      navigate("/");
    }
  }, [cancelPendingSheetClose, navigate, paramSelectedUser]);

  const toggleMenu = useCallback(() => {
    cancelPendingSheetClose();
    setSheetDragHeight(null);
    setSheetDragging(false);
    setPanelMode((prev) => {
      if (prev === "menu") return "none";
      setSheetExpanded(false);
      setMenuPage("root");
      return "menu";
    });
  }, [cancelPendingSheetClose]);

  const navigateMenuPage = useCallback((next: MenuPage) => {
    setMenuPage(next);
    sheetBodyRef.current?.scrollTo({ top: 0 });
  }, []);

  const handleRootAvatarClick = useCallback(() => {
    if (window.innerWidth >= 768) {
      setRootCardOpen((v) => !v);
    } else {
      cancelPendingSheetClose();
      setSheetDragHeight(null);
      setSheetDragging(false);
      setPanelMode((prev) => {
        if (prev === "root") return "none";
        setSheetExpanded(false);
        return "root";
      });
    }
  }, [cancelPendingSheetClose]);

  const finishSheetDrag = useCallback(
    (visibleHeight: number, velocityY: number, startDetent: "half" | "full") => {
      const nextDetent = resolveMobileSheetDetent({
        visibleHeight,
        velocityY,
        startDetent,
        metrics: sheetMetrics,
      });
      setSheetDragging(false);
      setSheetDragHeight(null);
      if (nextDetent === "closed") {
        cancelPendingSheetClose();
        setSheetClosing(true);
        sheetCloseTimerRef.current = setTimeout(() => {
          sheetCloseTimerRef.current = null;
          closePanel();
        }, 230);
      } else {
        cancelPendingSheetClose();
        setSheetExpanded(nextDetent === "full");
      }
    },
    [sheetMetrics, cancelPendingSheetClose, closePanel]
  );

  // Mobile bottom-sheet touch drag (continuous 1:1 tracking across half/full/close with momentum snap)
  useEffect(() => {
    const el = sheetRef.current;
    if (!el || panelMode === "none") return;

    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastMoveTime = 0;
    let velSampleY = 0;
    let velSampleTime = 0;
    let velocityY = 0;
    let startDetent: "half" | "full" = sheetExpanded ? "full" : "half";
    let startHeight = startDetent === "full" ? sheetMetrics.fullHeight : sheetMetrics.halfHeight;
    let lastVisibleHeight = startHeight;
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
      const now = performance.now();
      startX = t.clientX;
      startY = t.clientY;
      lastY = t.clientY;
      lastMoveTime = now;
      velSampleY = t.clientY;
      velSampleTime = now;
      velocityY = 0;
      startDetent = sheetExpanded ? "full" : "half";
      startHeight = startDetent === "full" ? sheetMetrics.fullHeight : sheetMetrics.halfHeight;
      lastVisibleHeight = startHeight;
      atTop = (sheetBodyRef.current?.scrollTop ?? 0) <= 1;
      lock = "none";
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      if (lock === "scroll" || lock === "horizontal") return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      const now = performance.now();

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
        } else if (!sheetExpanded && atTop && dy < -8 && Math.abs(dy) > Math.abs(dx)) {
          lock = "sheet";
          setSheetDragging(true);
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
        const dtSample = now - velSampleTime;
        if (dtSample >= 16) {
          velocityY = (t.clientY - velSampleY) / dtSample;
          if (dtSample >= 48) {
            velSampleY = lastY;
            velSampleTime = lastMoveTime;
          }
        }
        lastY = t.clientY;
        lastMoveTime = now;
        lastVisibleHeight = startHeight - dy;
        setSheetDragHeight(lastVisibleHeight);
      }
    };

    const onTouchEnd = () => {
      if (lock === "sheet") {
        const pausedMs = performance.now() - lastMoveTime;
        const releaseVelocity = pausedMs > 90 ? 0 : velocityY;
        finishSheetDrag(lastVisibleHeight, releaseVelocity, startDetent);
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
  }, [panelMode, sheetExpanded, sheetMetrics, finishSheetDrag]);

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
      const startDetent: "half" | "full" = sheetExpanded ? "full" : "half";
      const startHeight = startDetent === "full" ? sheetMetrics.fullHeight : sheetMetrics.halfHeight;
      let dragging = false;
      let lastY = startY;
      let lastMoveTime = performance.now();
      let velSampleY = startY;
      let velSampleTime = lastMoveTime;
      let velocityY = 0;
      let lastVisibleHeight = startHeight;

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        const now = performance.now();
        if (!dragging) {
          if (fromHandle ? Math.abs(dy) > 5 : dy > 6 || (!sheetExpanded && dy < -6)) {
            dragging = true;
            suppressHandleClickRef.current = true;
            setSheetDragging(true);
          } else {
            return;
          }
        }
        const dtSample = now - velSampleTime;
        if (dtSample >= 16) {
          velocityY = (ev.clientY - velSampleY) / dtSample;
          if (dtSample >= 48) {
            velSampleY = lastY;
            velSampleTime = lastMoveTime;
          }
        }
        lastY = ev.clientY;
        lastMoveTime = now;
        lastVisibleHeight = startHeight - dy;
        setSheetDragHeight(lastVisibleHeight);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (dragging) {
          const pausedMs = performance.now() - lastMoveTime;
          const releaseVelocity = pausedMs > 90 ? 0 : velocityY;
          finishSheetDrag(lastVisibleHeight, releaseVelocity, startDetent);
          setTimeout(() => {
            suppressHandleClickRef.current = false;
          }, 120);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [sheetExpanded, sheetMetrics, finishSheetDrag]
  );

  const rootResolvedName = resolveDisplayName(
    rootProfile?.profile.name,
    normalizedViewAs,
    rootProfile?.profile.nip05
  );

  const mobileSheetVisible =
    panelMode !== "none" && (panelMode !== "card" || activeCardRoute !== null);

  useEffect(() => {
    if (!mobileSheetVisible || !viewportSize.isMobile) {
      setSheetEntered(false);
      return;
    }
    const raf = requestAnimationFrame(() => setSheetEntered(true));
    return () => cancelAnimationFrame(raf);
  }, [mobileSheetVisible, viewportSize.isMobile]);

  const mobileSheetState: MobileSheetState =
    !mobileSheetVisible || sheetClosing ? "closed" : sheetExpanded ? "expanded" : "compact";
  const mobileSheetTargetVisibleHeight =
    sheetClosing || !sheetEntered
      ? 0
      : sheetDragHeight !== null
        ? sheetDragHeight
        : sheetExpanded
          ? sheetMetrics.fullHeight
          : sheetMetrics.halfHeight;
  const mobileSheetVisual = computeMobileSheetVisual(mobileSheetTargetVisibleHeight, sheetMetrics);
  const mobileSheetStyle: React.CSSProperties | undefined = viewportSize.isMobile
    ? {
        height: `${mobileSheetVisual.heightPx}px`,
        transform: `translate3d(0, ${mobileSheetVisual.translateYPx}px, 0)`,
        transition: sheetDragging
          ? "none"
          : "height 280ms cubic-bezier(0.22, 1, 0.36, 1), transform 260ms cubic-bezier(0.22, 1, 0.36, 1)",
      }
    : undefined;

  const headerLeft = (
    <SearchBox
      onSelect={onSelectFromSearch}
      profileCount={status.profileCount}
      graphVersion={status.version}
      menuOpen={panelMode === "menu"}
      onToggleMenu={toggleMenu}
    />
  );

  const viewingAsSignedIn = Boolean(signedInPubKey && normalizedViewAs === signedInPubKey);

  const headerRight = (
    <>
      {!signedInAccount ? (
        <button
          type="button"
          data-testid="topbar-sign-in"
          onClick={() => openSignInModal("create-profile")}
          className="pointer-events-auto inline-flex items-center justify-center h-10 md:h-11 px-3.5 rounded-full text-xs font-semibold border glass-control-active hover:brightness-110 transition cursor-pointer whitespace-nowrap select-none"
        >
          Sign in
        </button>
      ) : !viewingAsSignedIn ? (
        <button
          type="button"
          data-testid="topbar-account-btn"
          onClick={() => onSelect(signedInAccount.pubkey)}
          className={`pointer-events-auto inline-flex items-center gap-2 h-10 md:h-11 px-1.5 md:pl-1.5 md:pr-3 rounded-full border transition-colors cursor-pointer text-left select-none ${
            panelMode === "card" && selectedUser === signedInAccount.pubkey
              ? "glass-control-active"
              : "glass-control glass-control-interactive"
          }`}
          title="Open your profile"
          aria-label="Open your profile"
        >
          <Avatar
            width={28}
            pubKey={signedInAccount.pubkey}
            name={signedInAccount.name}
            showBadge={false}
            showTooltip={false}
          />
          <span className="hidden lg:flex flex-col min-w-0 leading-none">
            <span
              className={`text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 ${
                canWrite ? "text-emerald-300/95" : "text-violet-300/90"
              }`}
            >
              {canWrite ? "Signed in" : "Read-only"}
            </span>
            <UserName
              pubKey={signedInAccount.pubkey}
              name={signedInAccount.name}
              className="text-xs max-w-[96px] truncate leading-tight"
              realClassName="font-semibold text-slate-100"
              placeholderClassName="italic font-normal text-violet-200/80"
            />
          </span>
        </button>
      ) : null}

      {viewingAsSignedIn && signedInAccount ? (
        <div
          className={`pointer-events-auto inline-flex items-center h-10 md:h-11 rounded-full border overflow-hidden transition-colors select-none ${
            rootCardOpen ||
            panelMode === "root" ||
            (panelMode === "card" && selectedUser === signedInAccount.pubkey)
              ? "glass-control-active"
              : "glass-control"
          }`}
        >
          <button
            type="button"
            data-testid="topbar-account-btn"
            onClick={() => onSelect(signedInAccount.pubkey)}
            className="flex items-center gap-2 h-full pl-1.5 pr-2 md:pr-2.5 hover:bg-slate-700/40 transition-colors cursor-pointer text-left"
            title={`Signed in as ${rootResolvedName.text} — open your profile`}
            aria-label={`Open profile for ${rootResolvedName.text}`}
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
            <span className="hidden md:flex flex-col min-w-0 leading-none">
              <span
                className={`text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 ${
                  canWrite ? "text-emerald-300/95" : "text-violet-300/90"
                }`}
              >
                {canWrite ? "Signed in" : "Read-only"}
              </span>
              <UserName
                pubKey={normalizedViewAs}
                name={rootProfile?.profile.name}
                nip05={rootProfile?.profile.nip05}
                className="text-xs max-w-[116px] truncate leading-tight"
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-slate-300"
                lookupIfMissing={rootProfile !== null}
              />
            </span>
          </button>
          <span className="w-px h-5 bg-slate-600/45 shrink-0" aria-hidden="true" />
          <button
            type="button"
            data-testid="topbar-viewing-as-toggle"
            onClick={handleRootAvatarClick}
            aria-expanded={rootCardOpen || panelMode === "root"}
            aria-label="Toggle follow distance list"
            title="Toggle follow distance list"
            className="inline-flex items-center justify-center h-full px-2 md:px-2.5 text-slate-300 hover:text-white hover:bg-slate-700/45 transition-colors cursor-pointer"
          >
            <svg
              viewBox="0 0 20 20"
              fill="currentColor"
              className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                rootCardOpen || panelMode === "root" ? "rotate-180" : ""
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
      ) : (
        <button
          type="button"
          data-testid="topbar-viewing-as-toggle"
          onClick={handleRootAvatarClick}
          aria-expanded={rootCardOpen || panelMode === "root"}
          className={`pointer-events-auto flex items-center gap-2 h-10 md:h-11 rounded-full border px-1.5 md:pl-1.5 md:pr-2.5 transition-colors cursor-pointer text-left select-none ${
            rootCardOpen || panelMode === "root"
              ? "glass-control-active"
              : "glass-control glass-control-interactive"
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
          <span className="hidden md:flex flex-col min-w-0 leading-none">
            <span className="text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 text-violet-300/90">
              Viewing as
            </span>
            <UserName
              pubKey={normalizedViewAs}
              name={rootProfile?.profile.name}
              nip05={rootProfile?.profile.nip05}
              className="text-xs max-w-[116px] truncate leading-tight"
              realClassName="font-semibold text-slate-100"
              placeholderClassName="italic font-normal text-slate-300"
              lookupIfMissing={rootProfile !== null}
            />
          </span>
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
      )}
    </>
  );

  const renderViewingAsCardContent = (onCloseCard: () => void) => (
    <>
      <div
        data-sheet-handle="true"
        className="shrink-0 flex items-center justify-between gap-2 px-4 pt-1.5 md:pt-3.5 pb-2.5 border-b border-slate-800/80 select-none"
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
            <div
              className={`text-[10px] uppercase tracking-wider font-semibold leading-none mb-0.5 ${
                viewingAsSignedIn && canWrite ? "text-emerald-300/95" : "text-violet-300/90"
              }`}
            >
              {viewingAsSignedIn && canWrite ? "Signed in" : "Viewing as"}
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
          {!isHomeRoot && (
            <button
              type="button"
              data-testid="viewing-as-reset"
              onClick={resetToDefault}
              className="px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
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
          selectedPubKey={activeGraphSelectedPubKey ?? undefined}
          isDefaultRoot={isHomeRoot}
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
          selectedPubKey={activeGraphSelectedPubKey ?? ""}
          centerRequest={centerRequest}
          isDefaultRoot={isHomeRoot}
          layoutVersion={status.layoutVersion}
          ready={status.ready}
          leftPanelOpen={panelMode === "card" || panelMode === "menu"}
          hasOpenPanel={panelMode !== "none" || rootCardOpen}
          mobileSheetState={mobileSheetState}
          headerLeft={headerLeft}
          headerRight={headerRight}
          liveComposerUser={
            signedInAccount && canWrite
              ? { pubKey: signedInAccount.pubkey, name: signedInAccount.name }
              : null
          }
          onPostLiveNote={handlePostLiveNote}
          onFocusLivePost={handleFocusLivePost}
          onSelectUser={onSelect}
          onViewAsUser={handleViewAs}
          onResetToDefault={resetToDefault}
          onClickBackground={closePanel}
          onLiveCardExpandedChange={setLiveCardExpanded}
        />
      </Suspense>

      {/* Google-Maps floating left card (desktop) / Iris-Maps draggable bottom sheet (mobile) */}
      {panelMode !== "none" && (panelMode !== "card" || activeCardRoute !== null) && (
        <aside
          ref={sheetRef}
          onPointerDown={handleSheetPointerDown}
          aria-label={
            panelMode === "card"
              ? activeCardRoute?.kind === "thread"
                ? "Post thread"
                : "Profile details"
              : panelMode === "root"
                ? "Viewing as follow distances"
                : menuPage === "root"
                  ? "Menu"
                  : MENU_PAGE_TITLES[menuPage]
          }
          data-sheet-detent={sheetClosing ? "closed" : sheetExpanded ? "full" : "half"}
          style={mobileSheetStyle}
          className={`fixed z-30 flex flex-col glass-panel overflow-hidden inset-x-0 bottom-0 rounded-t-2xl border-t pb-[env(safe-area-inset-bottom)] ${
            sheetDragging ? "select-none" : ""
          } ${
            panelMode === "root"
              ? "md:hidden"
              : panelMode === "card"
                ? `md:inset-x-auto md:left-4 md:top-[4.5rem] md:w-[320px] xl:w-[348px] md:h-auto md:max-h-none ${
                    liveCardExpanded
                      ? signedInAccount && canWrite
                        ? "md:bottom-[15.25rem]"
                        : "md:bottom-[13rem]"
                      : "md:bottom-[5.75rem]"
                  } md:rounded-2xl md:border md:pb-0 md:!transform-none`
                : `md:inset-x-auto md:bottom-auto md:left-4 md:top-[4.5rem] md:w-[320px] xl:w-[348px] md:h-auto ${
                    liveCardExpanded
                      ? signedInAccount && canWrite
                        ? "md:max-h-[calc(100dvh-19.75rem)]"
                        : "md:max-h-[calc(100dvh-17.5rem)]"
                      : "md:max-h-[calc(100dvh-10.25rem)]"
                  } md:rounded-2xl md:border md:pb-0 md:!transform-none`
          }`}
        >
          {/* Mobile bottom-sheet grab handle (tap or drag up/down) */}
          <div
            data-sheet-handle="true"
            className="md:hidden shrink-0 pt-3 pb-2 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none select-none"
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

          {panelMode === "card" ? (
            renderedCardStack.map((entry) => {
              const isActive = activeCardRoute?.key === entry.key;
              return (
                <div
                  key={entry.key}
                  hidden={!isActive}
                  aria-hidden={!isActive}
                  data-card-route-key={entry.key}
                  data-card-active={isActive ? "true" : "false"}
                  className={isActive ? "flex-1 min-h-0 flex flex-col" : "hidden"}
                >
                  {entry.kind === "profile" ? (
                    <ProfileCard
                      pubKey={entry.pubKey}
                      currentUser={normalizedViewAs}
                      signedInPubKey={signedInPubKey}
                      canWrite={canWrite}
                      isSignedInFollowing={viewerFollowedSet.has(entry.pubKey.toLowerCase())}
                      followError={isActive ? followError : null}
                      onToggleFollow={handleToggleFollow}
                      onLikePost={handleLikePost}
                      onRepostPost={handleRepostPost}
                      onReplyPost={handleReplyPost}
                      onRequireSignIn={() => openSignInModal("create-profile")}
                      isDefaultRoot={isHomeRoot}
                      graphVersion={status.version}
                      ready={status.ready}
                      active={isActive}
                      embedded={true}
                      scrollBodyRef={getCardScrollRef(entry.key)}
                      focusedPost={
                        focusedPost?.pubKey.toLowerCase() === entry.pubKey.toLowerCase()
                          ? focusedPost
                          : null
                      }
                      onBack={canGoBackInCard ? handleCardBack : undefined}
                      onClose={closePanel}
                      onOpenThread={handleOpenThread}
                      viewAsSelectedUser={() => handleViewAs(entry.pubKey)}
                      onResetToDefault={resetToDefault}
                    />
                  ) : (
                    <ThreadCard
                      eventId={entry.eventId}
                      authorHint={entry.authorHint}
                      relaysHint={entry.relaysHint}
                      active={isActive}
                      currentUser={normalizedViewAs}
                      signedInPubKey={signedInPubKey}
                      canWrite={canWrite}
                      graphVersion={status.version}
                      ready={status.ready}
                      scrollBodyRef={getCardScrollRef(entry.key)}
                      onBack={handleCardBack}
                      onClose={closePanel}
                      onOpenThread={handleOpenThread}
                      onAuthorResolved={(pk) => handleThreadAuthorResolved(entry.eventId, pk)}
                      onLikePost={handleLikePost}
                      onRepostPost={handleRepostPost}
                      onReplyPost={handleReplyPost}
                      onRequireSignIn={() => openSignInModal("create-profile")}
                    />
                  )}
                </div>
              );
            })
          ) : panelMode === "root" ? (
            renderViewingAsCardContent(closePanel)
          ) : (
            <>
              {/* Side menu with subpage navigation */}
              <div
                data-sheet-handle="true"
                className="shrink-0 flex items-center justify-between gap-2 px-4 pt-1.5 md:pt-3.5 pb-2.5 border-b border-slate-700/55 select-none"
              >
                {menuPage === "root" ? (
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img
                      src={`${import.meta.env.BASE_URL}icon-192.png`}
                      alt=""
                      width={24}
                      height={24}
                      className="w-6 h-6 rounded-lg shadow-sm shrink-0"
                    />
                    <span className="text-sm font-semibold text-white truncate">
                      Nostr Social Graph
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 min-w-0">
                    <button
                      type="button"
                      data-testid="menu-back"
                      onClick={() => navigateMenuPage("root")}
                      className="inline-flex items-center justify-center w-8 h-8 -ml-1.5 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/75 transition-colors cursor-pointer shrink-0"
                      aria-label="Back to menu"
                      title="Back to menu"
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                        <path
                          fillRule="evenodd"
                          d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
                          clipRule="evenodd"
                        />
                      </svg>
                    </button>
                    <span className="text-sm font-semibold text-white truncate">
                      {MENU_PAGE_TITLES[menuPage]}
                    </span>
                    {menuPage === "data" && status.loading && (
                      <span className="loading loading-spinner loading-xs text-violet-400 shrink-0" />
                    )}
                  </div>
                )}
                <button
                  type="button"
                  onClick={closePanel}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
                  aria-label="Close menu"
                  title="Close (Esc)"
                >
                  <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                    <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                  </svg>
                </button>
              </div>

              <div ref={sheetBodyRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 flex flex-col gap-4">
                {menuPage === "root" ? (
                  <>
                    <nav aria-label="Menu sections" className="rounded-2xl glass-card divide-y divide-slate-800/75 overflow-hidden select-none">
                      <button
                        type="button"
                        data-testid="menu-item-account"
                        onClick={() => navigateMenuPage("account")}
                        className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                              <path d="M10 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3.465 14.493a1.23 1.23 0 0 0 .41 1.412A9.957 9.957 0 0 0 10 18c2.31 0 4.438-.784 6.131-2.1.43-.333.604-.903.408-1.41a7.002 7.002 0 0 0-13.074.003Z" />
                            </svg>
                          </span>
                          <span className="min-w-0">
                            <span className="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
                              Account
                            </span>
                            <span className="block text-[11px] text-slate-400 truncate mt-0.5">
                              {signedInAccount
                                ? signedInAccount.name || resolveDisplayName(undefined, signedInAccount.pubkey).text
                                : "Sign in with Nostr"}
                            </span>
                          </span>
                        </span>
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors" aria-hidden="true">
                          <path
                            fillRule="evenodd"
                            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      </button>

                      <button
                        type="button"
                        data-testid="menu-item-network"
                        onClick={() => navigateMenuPage("network")}
                        className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                              <path
                                fillRule="evenodd"
                                d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM4.332 8.027a6.012 6.012 0 0 1 1.912-2.706C6.512 5.73 6.974 6 7.5 6A1.5 1.5 0 0 1 9 7.5V8a2 2 0 0 0 4 0 2 2 0 0 1 1.523-1.943A5.977 5.977 0 0 1 16 10c0 .34-.028.675-.083 1H15a2 2 0 0 0-2 2v2.197A5.973 5.973 0 0 1 10 16v-2a2 2 0 0 0-2-2 2 2 0 0 1-2-2 2 2 0 0 0-1.668-1.973Z"
                                clipRule="evenodd"
                              />
                            </svg>
                          </span>
                          <span className="min-w-0">
                            <span className="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
                              Network &amp; Relays
                            </span>
                            <span className="block text-[11px] text-slate-400 truncate mt-0.5">
                              {liveNet.active
                                ? `${Object.values(liveNet.relayStates).filter((s) => s === "connected").length} connected relays${appSettings.enableP2P ? ` · ${liveNet.peerCount} P2P` : ""}`
                                : `${appSettings.relays.length - appSettings.disabledRelays.length} relays & peer network`}
                            </span>
                          </span>
                        </span>
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors" aria-hidden="true">
                          <path
                            fillRule="evenodd"
                            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      </button>

                      <button
                        type="button"
                        data-testid="menu-item-graph"
                        onClick={() => navigateMenuPage("graph")}
                        className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                              <path d="M13 4.5a2.5 2.5 0 1 1 .702 1.737L6.97 9.604a2.518 2.518 0 0 1 0 .792l6.733 3.367a2.5 2.5 0 1 1-.671 1.341l-6.733-3.367a2.5 2.5 0 1 1 0-3.475l6.733-3.366A2.52 2.52 0 0 1 13 4.5Z" />
                            </svg>
                          </span>
                          <span className="min-w-0">
                            <span className="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
                              Social Graph
                            </span>
                            <span className="block text-[11px] text-slate-400 truncate mt-0.5">
                              Avatars, mutes &amp; rankings
                            </span>
                          </span>
                        </span>
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors" aria-hidden="true">
                          <path
                            fillRule="evenodd"
                            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      </button>

                      <button
                        type="button"
                        data-testid="menu-item-data"
                        onClick={() => navigateMenuPage("data")}
                        className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                              <path d="M10 2C5.86 2 3 3.34 3 5v2c0 1.66 2.86 3 7 3s7-1.34 7-3V5c0-1.66-2.86-3-7-3Z" />
                              <path d="M3 9.76V12c0 1.66 2.86 3 7 3s7-1.34 7-3V9.76c-1.62 1.08-4.18 1.74-7 1.74s-5.38-.66-7-1.74Z" />
                              <path d="M3 14.76V16c0 1.66 2.86 3 7 3s7-1.34 7-3v-1.24c-1.62 1.08-4.18 1.74-7 1.74s-5.38-.66-7-1.74Z" />
                            </svg>
                          </span>
                          <span className="min-w-0">
                            <span className="flex items-center gap-2 text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
                              <span>Data</span>
                              {status.loading && (
                                <span className="loading loading-spinner loading-xs text-violet-400" />
                              )}
                            </span>
                            <span className="block text-[11px] text-slate-400 truncate mt-0.5">
                              {status.ready
                                ? `${status.stats.users.toLocaleString()} users · ${status.stats.follows.toLocaleString()} follows`
                                : status.progressStage || "Dataset presets & .bin import"}
                            </span>
                          </span>
                        </span>
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors" aria-hidden="true">
                          <path
                            fillRule="evenodd"
                            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      </button>

                      <button
                        type="button"
                        data-testid="menu-item-about"
                        onClick={() => navigateMenuPage("about")}
                        className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                              <path
                                fillRule="evenodd"
                                d="M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-7-4a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM9 9a.75.75 0 0 0 0 1.5h.253a.25.25 0 0 1 .244.304l-.459 2.066A1.75 1.75 0 0 0 10.747 15H11a.75.75 0 0 0 0-1.5h-.253a.25.25 0 0 1-.244-.304l.459-2.066A1.75 1.75 0 0 0 9.253 9H9Z"
                                clipRule="evenodd"
                              />
                            </svg>
                          </span>
                          <span className="min-w-0">
                            <span className="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
                              About
                            </span>
                            <span className="block text-[11px] text-slate-400 truncate mt-0.5">
                              Web of trust, repos &amp; stack.iris.to
                            </span>
                          </span>
                        </span>
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors" aria-hidden="true">
                          <path
                            fillRule="evenodd"
                            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      </button>
                    </nav>
                  </>
                ) : menuPage === "account" || menuPage === "network" || menuPage === "graph" ? (
                  <SettingsPanel
                    auth={auth}
                    status={status}
                    section={menuPage}
                    onSelectUser={onSelect}
                    onOpenSignIn={openSignInModal}
                    onSwitchAccount={handleSignedIn}
                    onSignOut={handleSignOutPrompt}
                    onResetToDefault={resetToDefault}
                    isHomeRoot={isHomeRoot}
                  />
                ) : menuPage === "data" ? (
                  <Stats status={status} embedded={true} />
                ) : (
                  <AboutPanel />
                )}
              </div>
            </>
          )}
        </aside>
      )}

      {/* Desktop expandable "Viewing as" card (persists on right while browsing users in left ProfileCard!) */}
      {rootCardOpen && (
        <aside
          aria-label="Viewing as follow distances"
          className="hidden md:flex fixed z-30 right-4 top-[4.75rem] w-[332px] max-h-[calc(100dvh-16rem)] flex-col rounded-2xl border glass-panel overflow-hidden"
        >
          {renderViewingAsCardContent(() => setRootCardOpen(false))}
        </aside>
      )}

      <SignInModal
        open={signInModalOpen}
        initialMode={signInModalMode}
        onClose={() => setSignInModalOpen(false)}
        onSignedIn={handleSignedIn}
        onSignedOut={handleSignedOutCleanup}
      />
    </div>
  );
};

export const App = () => (
  <Router basename={import.meta.env.BASE_URL}>
    <Routes>
      <Route path="/:selectedUser?" element={<Main />} />
      <Route path="*" element={<Main />} />
    </Routes>
  </Router>
);
