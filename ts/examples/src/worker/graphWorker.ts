/// <reference lib="webworker" />

import { CompactSocialGraph } from "./compactGraph";
import { FastProfileStore, type ProfileEntry, type SearchHit } from "./profileIndex";
import type {
  ApplyEventsDiffResult,
  DatasetTier,
  ExploreBucket,
  GraphStatusSnapshot,
  InitConfig,
  ProfileSummary,
  RelationKind,
  RelationsPage,
  ResolvedListEventDiff,
  TopProfileItem,
  VisualGraphPayload,
  WorkerRequest,
} from "./protocol";
import expandedMeta from "../utils/expandedGraphMeta.json";

const CACHE_NAME = "iris-social-graph-v2";
const CACHE_GRAPH_KEY = "https://graph.iris.to/__cache__/graph.bin";
const CACHE_META_KEY = "https://graph.iris.to/__cache__/graph-meta.json";
const CACHE_PROFILES_KEY = "https://graph.iris.to/__cache__/profiles.json";
const CACHE_LIVE_PROFILES_KEY = "https://graph.iris.to/__cache__/live-profiles-v1.json";
const LIVE_PROFILE_PERSIST_DEBOUNCE_MS = 1_500;

interface CachedGraphMeta {
  tier: DatasetTier;
  label: string;
  bytes: number;
  graphCompletedAt: number | null;
  expandedSha256?: string;
}

let graph: CompactSocialGraph = CompactSocialGraph.empty(expandedMeta.root);
let includeOvermutedPref = false;
const profiles = new FastProfileStore();
let initConfig: InitConfig | null = null;
let rawCurrentBytes: Uint8Array | null = null;
let currentTier: DatasetTier = "expanded";
let currentLabel = "Expanded (120k)";
let currentBytes = expandedMeta.bytes;
let currentCompletedAt: number | null = expandedMeta.graphCompletedAt;
let lastDecodeMs = 0;
let lastBfsMs = 0;
let versionCounter = 0;
let layoutVersionCounter = 0;
let activeAbort: AbortController | null = null;
let cachedExplore: { root: string; version: number; sampleCount: number; buckets: ExploreBucket[] } | null = null;
const relationCache = new Map<string, { root: string; version: number; ids: Uint32Array }>();
const MAX_RELATION_CACHE = 8;
const distancePageCache = new Map<string, { root: string; version: number; ids: Uint32Array }>();
const MAX_DISTANCE_PAGE_CACHE = 16;
let hashtreeSearchPromise: Promise<((q: string, limit: number) => Promise<SearchHit[]>) | null> | null = null;
let profileInitPromise: Promise<void> | null = null;
let liveProfilePersistTimer: ReturnType<typeof setTimeout> | null = null;

let status: GraphStatusSnapshot = {
  ready: false,
  loading: true,
  progressStage: "Loading social graph…",
  progressLoaded: 0,
  progressTotal: expandedMeta.bytes,
  error: null,
  datasetTier: currentTier,
  datasetLabel: currentLabel,
  datasetBytes: currentBytes,
  graphCompletedAt: currentCompletedAt,
  profileCount: 0,
  profilesSource: "loading",
  fullSnapshotBytes: expandedMeta.fullSnapshotBytes,
  fullProfileDataBytes: expandedMeta.fullProfileDataBytes,
  root: expandedMeta.root,
  decodeMs: 0,
  bfsMs: 0,
  stats: { users: 0, totalIdentities: 0, follows: 0, mutes: 0, sizeByDistance: {} },
  version: 0,
  layoutVersion: 0,
};

function emitStatus(patch: Partial<GraphStatusSnapshot> = {}): void {
  status = {
    ...status,
    ...patch,
    datasetTier: currentTier,
    datasetLabel: currentLabel,
    datasetBytes: currentBytes,
    graphCompletedAt: currentCompletedAt,
    profileCount: profiles.count,
    profilesSource: profiles.label,
    root: graph.getRoot(),
    decodeMs: lastDecodeMs,
    bfsMs: lastBfsMs,
    version: versionCounter,
    layoutVersion: layoutVersionCounter,
  };
  self.postMessage({ type: "status", status });
}

async function openCacheSafe(): Promise<Cache | null> {
  try {
    if (typeof caches !== "undefined") {
      return await caches.open(CACHE_NAME);
    }
  } catch {
    // Private browsing or unsupported Cache API.
  }
  return null;
}

async function persistGraphToCache(bytes: Uint8Array, meta: CachedGraphMeta): Promise<void> {
  const cache = await openCacheSafe();
  if (!cache) return;
  try {
    await cache.put(
      CACHE_GRAPH_KEY,
      new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream" } })
    );
    await cache.put(
      CACHE_META_KEY,
      new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } })
    );
  } catch {
    // Storage quota exceeded on giant 57 MB full graph; gracefully keep in memory only.
  }
}

async function readGraphFromCache(): Promise<{ bytes: Uint8Array; meta: CachedGraphMeta } | null> {
  const cache = await openCacheSafe();
  if (!cache) return null;
  try {
    const [binResp, metaResp] = await Promise.all([
      cache.match(CACHE_GRAPH_KEY),
      cache.match(CACHE_META_KEY),
    ]);
    if (!binResp || !metaResp) return null;
    const meta = (await metaResp.json()) as CachedGraphMeta;
    // Invalidate stale cached expanded snapshot if a newer build shipped a different sha256.
    if (meta.tier === "expanded" && meta.expandedSha256 !== expandedMeta.sha256) {
      return null;
    }
    const bytes = new Uint8Array(await binResp.arrayBuffer());
    return { bytes, meta };
  } catch {
    return null;
  }
}

async function persistProfilesToCache(bytes: Uint8Array): Promise<void> {
  const cache = await openCacheSafe();
  if (!cache) return;
  try {
    await cache.put(
      CACHE_PROFILES_KEY,
      new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/json" } })
    );
  } catch {
    // Quota exceeded; ignore.
  }
}

async function readProfilesFromCache(): Promise<string[][] | null> {
  const cache = await openCacheSafe();
  if (!cache) return null;
  try {
    const resp = await cache.match(CACHE_PROFILES_KEY);
    if (!resp) return null;
    return (await resp.json()) as string[][];
  } catch {
    return null;
  }
}

async function readLiveProfilesFromCache(): Promise<unknown | null> {
  const cache = await openCacheSafe();
  if (!cache) return null;
  try {
    const resp = await cache.match(CACHE_LIVE_PROFILES_KEY);
    if (!resp) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function persistLiveProfilesToCache(): Promise<void> {
  const cache = await openCacheSafe();
  if (!cache) return;
  try {
    const payload = JSON.stringify(profiles.serializeLiveCache());
    await cache.put(
      CACHE_LIVE_PROFILES_KEY,
      new Response(payload, { headers: { "Content-Type": "application/json" } })
    );
  } catch {
    // Storage quota exceeded; keep live profiles in memory only.
  }
}

function schedulePersistLiveProfiles(): void {
  if (liveProfilePersistTimer !== null) return;
  liveProfilePersistTimer = setTimeout(() => {
    liveProfilePersistTimer = null;
    void persistLiveProfilesToCache();
  }, LIVE_PROFILE_PERSIST_DEBOUNCE_MS);
}

async function fetchWithProgress(
  url: string,
  expectedTotal: number,
  stage: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
  const headerTotal = Number(resp.headers.get("content-length")) || expectedTotal;
  const reader = resp.body?.getReader();
  if (!reader) {
    return new Uint8Array(await resp.arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastReport = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    const now = performance.now();
    if (now - lastReport > 80) {
      lastReport = now;
      emitStatus({ progressStage: stage, progressLoaded: loaded, progressTotal: Math.max(headerTotal, loaded) });
    }
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  emitStatus({ progressStage: stage, progressLoaded: loaded, progressTotal: loaded });
  return out;
}

function loadGraphBytes(
  root: string,
  bytes: Uint8Array,
  tier: DatasetTier,
  label: string,
  completedAt: number | null
): void {
  emitStatus({ loading: true, progressStage: "Indexing graph…", error: null });
  const t0 = performance.now();
  const next = CompactSocialGraph.fromBinary(root, bytes);
  next.setIncludeOvermuted(includeOvermutedPref);
  const decodeMs = +(performance.now() - t0).toFixed(1);
  graph = next;
  rawCurrentBytes = bytes;
  currentTier = tier;
  currentLabel = label;
  currentBytes = bytes.length;
  currentCompletedAt = completedAt;
  lastDecodeMs = decodeMs;
  lastBfsMs = 0;
  versionCounter++;
  layoutVersionCounter++;
  cachedExplore = null;
  emitStatus({
    ready: true,
    loading: false,
    progressStage: "",
    progressLoaded: 0,
    progressTotal: 0,
    error: null,
    stats: graph.visibleSize(),
  });
}

async function initProfiles(profileDataUrl: string): Promise<void> {
  // Check cached full Hashtree profiles & cached live kind-0 profiles in parallel.
  const [cached, liveCached] = await Promise.all([
    readProfilesFromCache(),
    readLiveProfilesFromCache(),
  ]);
  if (cached && cached.length > 0) {
    profiles.loadRows(cached, "full-cached");
    profiles.hydrateLiveCache(liveCached);
    versionCounter++;
    cachedExplore = null;
    emitStatus();
    return;
  }
  try {
    const resp = await fetch(profileDataUrl);
    if (resp.ok) {
      const rows = (await resp.json()) as string[][];
      profiles.loadRows(rows, "starter");
    }
  } catch (err) {
    console.warn("Could not load starter profile data:", err);
  }
  profiles.hydrateLiveCache(liveCached);
  versionCounter++;
  cachedExplore = null;
  emitStatus();
}

async function getHashtreeSearch(): Promise<((q: string, limit: number) => Promise<SearchHit[]>) | null> {
  const indexRef = initConfig?.hashtreeIndexRef?.trim();
  if (!indexRef || !indexRef.startsWith("nhash1")) return null;
  if (!hashtreeSearchPromise) {
    hashtreeSearchPromise = (async () => {
      try {
        const { createHashtreeProfileSearch } = await import("../utils/profileSearch");
        const client = createHashtreeProfileSearch(indexRef, initConfig?.blossomServersRaw ?? null);
        if (!client) return null;
        return async (q: string, limit: number): Promise<SearchHit[]> => {
          const fetchLimit = Math.max(limit * 2, limit + 16);
          const results = await client.index.search(client.root, q, { limit: fetchLimit });
          const filtered: SearchHit[] = [];
          for (const r of results) {
            const pk = r.id.toLowerCase();
            const gid = graph.idOf(pk);
            if (gid !== -1 && !graph.getIncludeOvermuted() && graph.isOvermutedById(gid)) continue;
            const p = profiles.getProfile(pk);
            filtered.push({
              pubKey: pk,
              name: p?.name || pk,
              nip05: p?.nip05,
              picture: p?.picture,
              distance: gid === -1 ? 1000 : graph.getDistanceById(gid),
              followedByFriendsCount: gid === -1 ? 0 : graph.followedByFriendsCountById(gid),
              followerCount: gid === -1 ? 0 : graph.followerCountById(gid),
              score: 1 / Math.max(r.score, 1),
            });
            if (filtered.length >= limit) break;
          }
          return filtered;
        };
      } catch (err) {
        console.warn("Invalid hashtree profile search index:", err);
        return null;
      }
    })();
  }
  return hashtreeSearchPromise;
}

function entryForId(id: number): ProfileEntry {
  const pk = graph.strOf(id);
  const p = profiles.getProfile(pk);
  if (p) return p;
  return { pubKey: pk, name: "" };
}

function buildProfileSummary(pubKey: string): ProfileSummary {
  const pk = pubKey.toLowerCase();
  const id = graph.idOf(pk);
  const rootId = graph.getRootId();
  const distance = id === -1 ? 1000 : graph.getDistanceById(id);
  const followingCount = id === -1 ? 0 : graph.visibleFollowingCountById(id);
  const followerCount = id === -1 ? 0 : graph.visibleFollowerCountById(id);
  const mutedCount = id === -1 ? 0 : graph.mutedCountById(id);
  const mutedByCount = id === -1 ? 0 : graph.mutedByCountById(id);
  const isFollowingRoot = id !== -1 && id !== rootId && graph.isFollowingById(id, rootId);
  const isFollowedByRoot = id !== -1 && id !== rootId && graph.isFollowingById(rootId, id);
  const isMutedByRoot = id !== -1 && id !== rootId && graph.isMutingById(rootId, id);
  const isOvermuted = id !== -1 && graph.isOvermutedById(id);
  const fbf = id === -1 ? { count: 0, sampleIds: [] } : graph.followedByFriendsSummaryById(id, 4);
  const mbf = id === -1 ? { count: 0, sampleIds: [] } : graph.mutedByFriendsSummaryById(id, 3);
  const profile = profiles.getProfile(pk) ?? { pubKey: pk, name: "" };

  return {
    pubKey: pk,
    distance,
    followingCount,
    followerCount,
    mutedCount,
    mutedByCount,
    isFollowingRoot,
    isFollowedByRoot,
    isMutedByRoot,
    isOvermuted,
    followedByFriendsCount: fbf.count,
    followedByFriends: fbf.sampleIds.map(entryForId),
    mutedByFriendsCount: mbf.count,
    mutedByFriends: mbf.sampleIds.map(entryForId),
    profile,
  };
}

function buildRelationsPage(
  pubKey: string,
  relation: RelationKind,
  offset: number,
  limit: number,
  shuffleSeed = 0
): RelationsPage {
  const pk = pubKey.toLowerCase();
  const root = graph.getRoot();
  const normalizedSeed = Math.trunc(shuffleSeed) >>> 0;
  const key = `${pk}:${relation}:${normalizedSeed}`;
  let entry = relationCache.get(key);
  if (!entry || entry.root !== root || entry.version !== versionCounter) {
    const ids = graph.getSortedRelationIds(pk, relation, normalizedSeed);
    if (relationCache.size >= MAX_RELATION_CACHE) {
      const oldest = relationCache.keys().next().value;
      if (oldest !== undefined) relationCache.delete(oldest);
    }
    entry = { root, version: versionCounter, ids };
    relationCache.set(key, entry);
  }
  const total = entry.ids.length;
  const start = Math.max(0, Math.min(total, Math.floor(offset)));
  const end = Math.min(total, start + Math.max(1, Math.min(100, Math.floor(limit))));
  const items = [];
  for (let i = start; i < end; i++) {
    const id = entry.ids[i];
    const dist = graph.getDistanceById(id);
    const fbfCount = dist === 2 ? graph.followedByFriendsSummaryById(id, 0).count : 0;
    items.push({
      ...entryForId(id),
      distance: dist,
      followerCount: graph.followerCountById(id),
      followedByFriendsCount: fbfCount,
    });
  }
  return { items, total, hasMore: end < total };
}

function buildDistanceUsersPage(
  distance: number,
  offset: number,
  limit: number,
  shuffleSeed = 0,
  andAbove = false
): RelationsPage {
  const root = graph.getRoot();
  const normalizedSeed = Math.trunc(shuffleSeed) >>> 0;
  const key = `${distance}:${andAbove ? "plus" : "eq"}:${normalizedSeed}`;
  let entry = distancePageCache.get(key);
  if (!entry || entry.root !== root || entry.version !== layoutVersionCounter) {
    const ids = graph.getDistanceUserIds(distance, normalizedSeed, andAbove);
    if (distancePageCache.size >= MAX_DISTANCE_PAGE_CACHE) {
      const oldest = distancePageCache.keys().next().value;
      if (oldest !== undefined) distancePageCache.delete(oldest);
    }
    entry = { root, version: layoutVersionCounter, ids };
    distancePageCache.set(key, entry);
  }
  const total = entry.ids.length;
  const start = Math.max(0, Math.min(total, Math.floor(offset)));
  const end = Math.min(total, start + Math.max(1, Math.min(100, Math.floor(limit))));
  const items = [];
  for (let i = start; i < end; i++) {
    const id = entry.ids[i];
    const actualDist = andAbove ? graph.getDistanceById(id) : distance;
    const fbfCount = actualDist === 2 ? graph.followedByFriendsCountById(id) : 0;
    items.push({
      ...entryForId(id),
      distance: actualDist,
      followerCount: graph.followerCountById(id),
      followedByFriendsCount: fbfCount,
    });
  }
  return { items, total, hasMore: end < total };
}

function buildExploreSummary(sampleCount: number, reshuffle = false): ExploreBucket[] {
  const root = graph.getRoot();
  if (
    !reshuffle &&
    cachedExplore &&
    cachedExplore.root === root &&
    cachedExplore.version === versionCounter &&
    cachedExplore.sampleCount === sampleCount
  ) {
    return cachedExplore.buckets;
  }
  const sz = graph.visibleSize();
  const allDistances = Object.keys(sz.sizeByDistance)
    .map(Number)
    .filter((d) => Number.isFinite(d) && d >= 0 && (sz.sizeByDistance[d] ?? 0) > 0)
    .sort((a, b) => a - b);

  const EXPLORE_PLUS_BUCKET_DISTANCE = 10;
  const buckets: ExploreBucket[] = [];
  for (const d of allDistances) {
    if (d >= EXPLORE_PLUS_BUCKET_DISTANCE) continue;
    const ids = reshuffle
      ? graph.sampleUsersByDistance(d, sampleCount)
      : d <= 1
        ? graph.topUsersAtDistance(d, sampleCount)
        : graph.sampleUsersByDistance(d, sampleCount);
    buckets.push({
      distance: d,
      count: sz.sizeByDistance[d] ?? 0,
      samples: ids.map((id) => ({
        ...entryForId(id),
        followerCount: graph.followerCountById(id),
        distance: d,
      })),
    });
  }

  let count10Plus = 0;
  for (const d of allDistances) {
    if (d >= EXPLORE_PLUS_BUCKET_DISTANCE) count10Plus += sz.sizeByDistance[d] ?? 0;
  }
  if (count10Plus > 0) {
    const ids =
      sampleCount > 0
        ? Array.from(
            graph
              .getDistanceUserIds(EXPLORE_PLUS_BUCKET_DISTANCE, reshuffle ? 1 : 0, true)
              .subarray(0, sampleCount)
          )
        : [];
    buckets.push({
      distance: EXPLORE_PLUS_BUCKET_DISTANCE,
      andAbove: true,
      count: count10Plus,
      samples: ids.map((id) => ({
        ...entryForId(id),
        followerCount: graph.followerCountById(id),
        distance: graph.getDistanceById(id),
      })),
    });
  }

  cachedExplore = { root, version: versionCounter, sampleCount, buckets };
  return buckets;
}

async function handleLoadFullSnapshot(includeProfiles: boolean): Promise<void> {
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  try {
    emitStatus({
      loading: true,
      progressStage: "Resolving signed Hashtree snapshot…",
      progressLoaded: 0,
      progressTotal: status.fullSnapshotBytes,
      error: null,
    });
    const { openGraphSnapshot } = await import("../../../src/hashtreeSnapshot");
    const snap = await openGraphSnapshot({ signal: controller.signal });
    const fullSize = snap.manifest.files["social-graph-v4.bin"].size;
    const profSize = snap.manifest.files["profile-data.json"].size;
    emitStatus({
      fullSnapshotBytes: fullSize,
      fullProfileDataBytes: profSize,
      progressStage: "Downloading full Nostr graph…",
      progressLoaded: 0,
      progressTotal: fullSize,
    });
    const fullBytes = await snap.readFile("social-graph-v4.bin", {
      signal: controller.signal,
      prefetch: 6,
      onProgress: (loaded, total) => {
        emitStatus({
          progressStage: "Downloading full Nostr graph…",
          progressLoaded: loaded,
          progressTotal: total,
        });
      },
    });
    loadGraphBytes(
      graph.getRoot(),
      fullBytes,
      "full",
      "Full Nostr Graph (Live Hashtree)",
      snap.manifest.graph_completed_at
    );
    void persistGraphToCache(fullBytes, {
      tier: "full",
      label: "Full Nostr Graph (Live Hashtree)",
      bytes: fullBytes.length,
      graphCompletedAt: snap.manifest.graph_completed_at,
    });

    if (includeProfiles && profiles.label !== "full" && profiles.label !== "full-cached") {
      const profCount = snap.manifest.stats?.profiles ?? expandedMeta.fullProfiles;
      const profLabel = profCount
        ? `Downloading ~${Math.round(profCount / 1000)}k live profiles…`
        : "Downloading live profiles…";
      emitStatus({
        loading: true,
        progressStage: profLabel,
        progressLoaded: 0,
        progressTotal: profSize,
      });
      const profBytes = await snap.readFile("profile-data.json", {
        signal: controller.signal,
        prefetch: 6,
        onProgress: (loaded, total) => {
          emitStatus({
            progressStage: profLabel,
            progressLoaded: loaded,
            progressTotal: total,
          });
        },
      });
      emitStatus({ progressStage: "Indexing profiles…" });
      const rows = JSON.parse(new TextDecoder().decode(profBytes)) as string[][];
      profiles.loadRows(rows, "full");
      versionCounter++;
      layoutVersionCounter++;
      cachedExplore = null;
      void persistProfilesToCache(profBytes);
      emitStatus({
        loading: false,
        progressStage: "",
        progressLoaded: 0,
        progressTotal: 0,
      });
    }
  } catch (err) {
    if (controller.signal.aborted) {
      emitStatus({ loading: false, progressStage: "", progressLoaded: 0, progressTotal: 0 });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to load full graph snapshot";
    emitStatus({ loading: false, progressStage: "", error: msg });
    throw err;
  } finally {
    if (activeAbort === controller) activeAbort = null;
  }
}

async function handleLoadFullProfiles(): Promise<void> {
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  try {
    emitStatus({
      loading: true,
      progressStage: "Resolving signed Hashtree profiles…",
      progressLoaded: 0,
      progressTotal: status.fullProfileDataBytes,
      error: null,
    });
    const { openGraphSnapshot } = await import("../../../src/hashtreeSnapshot");
    const snap = await openGraphSnapshot({ signal: controller.signal });
    const profSize = snap.manifest.files["profile-data.json"].size;
    const profBytes = await snap.readFile("profile-data.json", {
      signal: controller.signal,
      prefetch: 6,
      onProgress: (loaded, total) => {
        emitStatus({
          progressStage: "Downloading live profiles…",
          progressLoaded: loaded,
          progressTotal: total,
        });
      },
    });
    emitStatus({ progressStage: "Indexing profiles…" });
    const rows = JSON.parse(new TextDecoder().decode(profBytes)) as string[][];
    profiles.loadRows(rows, "full");
    versionCounter++;
    layoutVersionCounter++;
    cachedExplore = null;
    void persistProfilesToCache(profBytes);
    emitStatus({ loading: false, progressStage: "", progressLoaded: 0, progressTotal: 0 });
  } catch (err) {
    if (controller.signal.aborted) {
      emitStatus({ loading: false, progressStage: "", progressLoaded: 0, progressTotal: 0 });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to load live profiles";
    emitStatus({ loading: false, progressStage: "", error: msg });
    throw err;
  } finally {
    if (activeAbort === controller) activeAbort = null;
  }
}

async function handleLoadPreset(tier: "expanded" | "mobile"): Promise<void> {
  if (!initConfig) throw new Error("Worker not initialized");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  try {
    const isExpanded = tier === "expanded";
    const url = isExpanded ? initConfig.expandedUrl : initConfig.mobileUrl;
    const expected = isExpanded ? expandedMeta.bytes : 1_420_000;
    const label = isExpanded ? "Expanded (120k)" : "Compact Mobile (26k)";
    const bytes = await fetchWithProgress(url, expected, `Loading ${label}…`, controller.signal);
    loadGraphBytes(graph.getRoot(), bytes, tier, label, isExpanded ? expandedMeta.graphCompletedAt : null);
    void persistGraphToCache(bytes, {
      tier,
      label,
      bytes: bytes.length,
      graphCompletedAt: isExpanded ? expandedMeta.graphCompletedAt : null,
      expandedSha256: isExpanded ? expandedMeta.sha256 : undefined,
    });
  } finally {
    if (activeAbort === controller) activeAbort = null;
  }
}

async function handleInit(config: InitConfig): Promise<GraphStatusSnapshot> {
  initConfig = config;
  includeOvermutedPref = config.includeOvermuted === true;
  graph.setIncludeOvermuted(includeOvermutedPref);
  profileInitPromise = initProfiles(config.profileDataUrl);
  const profileTask = profileInitPromise;

  // Try locally cached graph first (e.g. if user previously loaded the Full 57 MB Nostr graph).
  const cached = await readGraphFromCache();
  if (cached) {
    try {
      loadGraphBytes(
        config.root,
        cached.bytes,
        cached.meta.tier,
        cached.meta.label,
        cached.meta.graphCompletedAt
      );
      await profileTask;
      return status;
    } catch {
      // Fall back to fresh expanded snapshot.
    }
  }

  try {
    const bytes = await fetchWithProgress(
      config.expandedUrl,
      expandedMeta.bytes,
      "Downloading expanded graph…"
    );
    loadGraphBytes(
      config.root,
      bytes,
      "expanded",
      "Expanded (120k)",
      expandedMeta.graphCompletedAt
    );
    void persistGraphToCache(bytes, {
      tier: "expanded",
      label: "Expanded (120k)",
      bytes: bytes.length,
      graphCompletedAt: expandedMeta.graphCompletedAt,
      expandedSha256: expandedMeta.sha256,
    });
  } catch (err) {
    // Fallback to compact mobile snapshot if expanded asset is absent in custom setups.
    console.warn("Expanded snapshot unavailable, falling back to mobile snapshot:", err);
    const bytes = await fetchWithProgress(config.mobileUrl, 1_420_000, "Downloading mobile graph…");
    loadGraphBytes(config.root, bytes, "mobile", "Compact Mobile (26k)", null);
  }

  await profileTask;
  return status;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    switch (req.type) {
      case "init": {
        const res = await handleInit(req.config);
        self.postMessage({ id: req.id, ok: true, result: res });
        break;
      }
      case "setRoot": {
        const bfsMs = graph.setRoot(req.root);
        lastBfsMs = +bfsMs.toFixed(1);
        versionCounter++;
        layoutVersionCounter++;
        cachedExplore = null;
        emitStatus({ stats: graph.visibleSize() });
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "setIncludeOvermuted": {
        includeOvermutedPref = Boolean(req.includeOvermuted);
        const changed = graph.setIncludeOvermuted(includeOvermutedPref);
        if (changed) {
          versionCounter++;
          layoutVersionCounter++;
          cachedExplore = null;
          relationCache.clear();
          distancePageCache.clear();
          emitStatus({ stats: graph.visibleSize() });
        }
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "getProfileSummary": {
        self.postMessage({ id: req.id, ok: true, result: buildProfileSummary(req.pubKey) });
        break;
      }
      case "getRelationsPage": {
        self.postMessage({
          id: req.id,
          ok: true,
          result: buildRelationsPage(
            req.pubKey,
            req.relation,
            req.offset,
            req.limit,
            req.shuffleSeed ?? 0
          ),
        });
        break;
      }
      case "getDistanceUsersPage": {
        self.postMessage({
          id: req.id,
          ok: true,
          result: buildDistanceUsersPage(
            req.distance,
            req.offset,
            req.limit,
            req.shuffleSeed ?? 0,
            req.andAbove ?? false
          ),
        });
        break;
      }
      case "getExploreSummary": {
        self.postMessage({
          id: req.id,
          ok: true,
          result: buildExploreSummary(req.sampleCount, req.reshuffle),
        });
        break;
      }
      case "search": {
        if (profileInitPromise) await profileInitPromise;
        const htSearch = await getHashtreeSearch();
        const hits = htSearch
          ? await htSearch(req.query, req.limit)
          : profiles.search(req.query, graph, req.limit);
        self.postMessage({ id: req.id, ok: true, result: hits });
        break;
      }
      case "extractVisualSubgraph": {
        if (profileInitPromise) await profileInitPromise;
        const postExtractProgress = (stage: string, progress: number) => {
          self.postMessage({
            type: "progress",
            id: req.id,
            stage,
            progress: Math.max(0, Math.min(1, progress)),
          });
        };
        const sub = graph.extractVisualSubgraph(req.options, ({ stage, progress }) => {
          postExtractProgress(stage, progress * 0.88);
        });
        postExtractProgress("Loading profiles", 0.9);
        const names = new Array<string>(sub.nodeCount);
        const nip05s = new Array<string>(sub.nodeCount);
        const pictures = new Array<string | undefined>(sub.nodeCount);
        const profileChecked = new Uint8Array(sub.nodeCount);
        const nowSec = Math.floor(Date.now() / 1000);
        for (let i = 0; i < sub.nodeCount; i++) {
          const pk = sub.pubKeys[i];
          const p = profiles.getProfile(pk);
          names[i] = p?.name || "";
          nip05s[i] = p?.nip05 || "";
          pictures[i] = p?.picture;
          if (profiles.isProfileRecentlyChecked(pk, nowSec)) {
            profileChecked[i] = 1;
          }
        }
        postExtractProgress("Loading profiles", 1);
        const payload: VisualGraphPayload = {
          ...sub,
          names,
          nip05s,
          pictures,
          profileChecked,
        };
        self.postMessage(
          { id: req.id, ok: true, result: payload },
          [
            payload.distances.buffer,
            payload.followerCounts.buffer,
            payload.followingCounts.buffer,
            payload.mutualFriendCounts.buffer,
            payload.edges.buffer,
            payload.edgeDistances.buffer,
            payload.edgeFlags.buffer,
            profileChecked.buffer,
          ]
        );
        break;
      }
      case "loadFullSnapshot": {
        await handleLoadFullSnapshot(req.includeProfiles);
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "loadFullProfiles": {
        await handleLoadFullProfiles();
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "loadPreset": {
        await handleLoadPreset(req.tier);
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "loadBinary": {
        const incoming = new Uint8Array(req.buffer);
        if (req.merge) {
          emitStatus({ loading: true, progressStage: "Merging graph file…", error: null });
          const t0 = performance.now();
          graph = graph.mergeBinary(incoming);
          rawCurrentBytes = null;
          lastDecodeMs = +(performance.now() - t0).toFixed(1);
          currentTier = "custom";
          currentLabel = `Merged (${req.label})`;
          versionCounter++;
          layoutVersionCounter++;
          cachedExplore = null;
          const exported = graph.toBinaryV5();
          rawCurrentBytes = exported;
          currentBytes = exported.length;
          emitStatus({
            ready: true,
            loading: false,
            progressStage: "",
            stats: graph.visibleSize(),
          });
          void persistGraphToCache(exported, {
            tier: "custom",
            label: currentLabel,
            bytes: exported.length,
            graphCompletedAt: null,
          });
        } else {
          loadGraphBytes(graph.getRoot(), incoming, "custom", req.label || "Custom file", null);
          void persistGraphToCache(incoming, {
            tier: "custom",
            label: currentLabel,
            bytes: incoming.length,
            graphCompletedAt: null,
          });
        }
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "exportBinary": {
        const bytes = rawCurrentBytes ? new Uint8Array(rawCurrentBytes) : graph.toBinaryV5();
        self.postMessage({ id: req.id, ok: true, result: bytes.buffer }, [bytes.buffer]);
        break;
      }
      case "applyEvents":
      case "applyEventsWithDiffs": {
        const rootBeforeFollows = graph.followingCountById(graph.getRootId());
        const { changed, diffs } = graph.applyEventsWithDiffs(req.events);
        if (changed) {
          rawCurrentBytes = null;
          versionCounter++;
          const rootAfterFollows = graph.followingCountById(graph.getRootId());
          if (req.refreshLayout || (rootBeforeFollows === 0 && rootAfterFollows > 0)) {
            layoutVersionCounter++;
          }
          cachedExplore = null;
          emitStatus({ stats: graph.visibleSize() });
        }
        if (req.type === "applyEventsWithDiffs") {
          const resolvedDiffs: ResolvedListEventDiff[] = diffs.map((d) => {
            if (!d.targetPubKey) return d;
            const tid = graph.idOf(d.targetPubKey);
            const targetDistance = tid === -1 ? 1000 : graph.getDistanceById(tid);
            const targetMutual =
              tid === -1 || targetDistance !== 2 ? 0 : graph.followedByFriendsCountById(tid);
            return {
              ...d,
              targetProfile: profiles.getProfile(d.targetPubKey),
              targetDistance,
              targetMutual,
            };
          });
          const res: ApplyEventsDiffResult = { changed, diffs: resolvedDiffs };
          self.postMessage({ id: req.id, ok: true, result: res });
        } else {
          self.postMessage({ id: req.id, ok: true, result: changed });
        }
        break;
      }
      case "upsertProfile": {
        const changed = profiles.upsertLiveProfile(req.profile);
        if (changed) {
          schedulePersistLiveProfiles();
        }
        self.postMessage({ id: req.id, ok: true, result: changed });
        break;
      }
      case "markProfilesChecked": {
        const changed = profiles.markProfilesChecked(req.pubKeys);
        if (changed) {
          schedulePersistLiveProfiles();
        }
        self.postMessage({ id: req.id, ok: true, result: changed });
        break;
      }
      case "getTopProfiles": {
        const ranked = graph.getTopRankedIds(req.ranking, req.limit);
        const items: TopProfileItem[] = ranked.map(({ id, count }) => {
          const pk = graph.strOf(id);
          const p = profiles.getProfile(pk);
          return {
            pubKey: pk,
            name: p?.name || "",
            nip05: p?.nip05,
            picture: p?.picture,
            about: p?.about,
            website: p?.website,
            count,
            distance: graph.getDistanceById(id),
          };
        });
        self.postMessage({ id: req.id, ok: true, result: items });
        break;
      }
      case "getFollowingPubKeys": {
        self.postMessage({ id: req.id, ok: true, result: graph.getFollowingPubKeys(req.pubKey) });
        break;
      }
      case "getSpotlightConnections": {
        self.postMessage({
          id: req.id,
          ok: true,
          result: graph.getNodeSpotlightConnections(req.pubKey, { maxTotal: req.maxTotal }),
        });
        break;
      }
      case "filterSocialGraphPubKeys": {
        const maxDistance = req.maxDistance ?? 5;
        const allowed: string[] = [];
        for (const rawPk of req.pubKeys) {
          const pk = rawPk.toLowerCase();
          if (graph.isInSocialGraph(pk, maxDistance)) {
            allowed.push(pk);
          }
        }
        self.postMessage({ id: req.id, ok: true, result: allowed });
        break;
      }
      case "recalculateDistances": {
        lastBfsMs = graph.recalculateDistances();
        versionCounter++;
        layoutVersionCounter++;
        cachedExplore = null;
        relationCache.clear();
        distancePageCache.clear();
        emitStatus({ stats: graph.visibleSize() });
        self.postMessage({ id: req.id, ok: true, result: status });
        break;
      }
      case "clearCache": {
        if (liveProfilePersistTimer !== null) {
          clearTimeout(liveProfilePersistTimer);
          liveProfilePersistTimer = null;
        }
        profiles.clearLiveCache();
        try {
          if (typeof caches !== "undefined") {
            await caches.delete(CACHE_NAME);
          }
        } catch {
          // Ignore private browsing / unsupported Cache API errors
        }
        self.postMessage({ id: req.id, ok: true, result: true });
        break;
      }
      case "cancelDownload": {
        activeAbort?.abort();
        self.postMessage({ id: req.id, ok: true, result: true });
        break;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    self.postMessage({ id: req.id, ok: false, error: msg });
  }
};
