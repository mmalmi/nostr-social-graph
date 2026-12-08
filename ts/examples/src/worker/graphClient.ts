/// <reference types="vite/client" />
import mobileGraphUrl from "../../../data/socialGraph.bin?url";
import profileDataUrl from "../../../data/profileData.json?url";
import expandedMeta from "../utils/expandedGraphMeta.json";
import { settingsStore } from "../utils/settings";
import { deriveExploreBucketsFromSizeByDistance } from "../utils/profileStability";
import type {
  ApplyEventsDiffResult,
  ExploreBucket,
  GraphStatusSnapshot,
  NostrListEvent,
  ProfileEntry,
  ProfileSummary,
  RelationKind,
  RelationsPage,
  SearchHit,
  SpotlightConnectionsResult,
  TopProfileItem,
  TopProfileRanking,
  VisualGraphPayload,
  VisualSubgraphOptions,
  WorkerResponse,
} from "./protocol";

export const LOCALSTORAGE_PUBLICKEY = "iris.search.currentUser";
export const DEFAULT_SOCIAL_GRAPH_ROOT = expandedMeta.root;

type Listener = (status: GraphStatusSnapshot) => void;
type ProfileListener = (profile: ProfileEntry) => void;

export interface KnownGraphHint {
  distance?: number;
  followedByFriendsCount?: number;
  followingCount?: number;
  followerCount?: number;
}

function randomNonZeroSeed(): number {
  return ((Math.random() * 0xffffffff) >>> 0) || 1;
}

class GraphWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      onProgress?: (stage: string, progress: number) => void;
    }
  >();
  private listeners = new Set<Listener>();
  private profileListeners = new Set<ProfileListener>();
  private listUpdateListeners = new Set<(pubKeys: ReadonlySet<string>) => void>();
  private liveProfiles = new Map<string, ProfileEntry>();
  private knownProfiles = new Map<string, ProfileEntry>();
  private recentlyCheckedPubKeys = new Set<string>();
  private visualSubgraphProfiles: {
    indexByPubKey: Map<string, number>;
    names: string[];
    nip05s: string[];
    pictures: (string | undefined)[];
    distances: Uint8Array;
    followingCounts: Uint32Array;
    followerCounts: Uint32Array;
    mutualFriendCounts: Uint32Array;
  } | null = null;
  private graphHints = new Map<string, KnownGraphHint>();
  private defaultFollowingSeeds = new Map<string, number>();
  private summaryCache = new Map<string, ProfileSummary>();
  private inFlightSummaries = new Map<string, Promise<ProfileSummary>>();
  private firstRelationsCache = new Map<string, RelationsPage>();
  private inFlightRelations = new Set<string>();
  private firstDistancePageCache = new Map<string, RelationsPage>();
  private inFlightDistancePages = new Set<string>();
  private exploreSummaryCache: ExploreBucket[] | null = null;
  private socialGraphMemberCache = new Map<string, boolean>();
  private cacheKeyPrefix = "";
  private layoutCacheKeyPrefix = "";
  private currentStatus: GraphStatusSnapshot = {
    ready: false,
    loading: true,
    progressStage: "Loading social graph…",
    progressLoaded: 0,
    progressTotal: expandedMeta.bytes,
    error: null,
    datasetTier: "expanded",
    datasetLabel: "Expanded (120k)",
    datasetBytes: expandedMeta.bytes,
    graphCompletedAt: expandedMeta.graphCompletedAt,
    profileCount: 0,
    profilesSource: "loading",
    fullSnapshotBytes: expandedMeta.fullSnapshotBytes,
    fullProfileDataBytes: expandedMeta.fullProfileDataBytes,
    root: DEFAULT_SOCIAL_GRAPH_ROOT,
    decodeMs: 0,
    bfsMs: 0,
    stats: {
      users: 0,
      totalIdentities: 0,
      follows: 0,
      mutes: 0,
      sizeByDistance: {},
    },
    version: 0,
    layoutVersion: 0,
  };
  private initStarted = false;

  constructor() {
    this.worker = new Worker(new URL("./graphWorker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if ("status" in msg) {
        const nextPrefix = `${msg.status.root}:${msg.status.version}`;
        const nextLayoutPrefix = `${msg.status.root}:${msg.status.layoutVersion}`;
        if (nextPrefix !== this.cacheKeyPrefix) {
          this.cacheKeyPrefix = nextPrefix;
          this.socialGraphMemberCache.clear();
        }
        if (nextLayoutPrefix !== this.layoutCacheKeyPrefix) {
          this.layoutCacheKeyPrefix = nextLayoutPrefix;
          this.graphHints.clear();
          this.summaryCache.clear();
          this.inFlightSummaries.clear();
          this.firstRelationsCache.clear();
          this.inFlightRelations.clear();
          this.firstDistancePageCache.clear();
          this.inFlightDistancePages.clear();
          this.exploreSummaryCache = null;
        }
        this.currentStatus = msg.status;
        for (const fn of this.listeners) fn(msg.status);
        return;
      }
      if ("type" in msg && msg.type === "progress") {
        this.pending.get(msg.id)?.onProgress?.(msg.stage, msg.progress);
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    };
    this.worker.onerror = (err) => {
      console.error("Graph worker error:", err);
    };
  }

  getStatus(): GraphStatusSnapshot {
    return this.currentStatus;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeProfiles(listener: ProfileListener): () => void {
    this.profileListeners.add(listener);
    return () => this.profileListeners.delete(listener);
  }

  subscribeListUpdates(listener: (pubKeys: ReadonlySet<string>) => void): () => void {
    this.listUpdateListeners.add(listener);
    return () => this.listUpdateListeners.delete(listener);
  }

  private invalidatePubKeyListCaches(pubKeys: ReadonlySet<string>): void {
    if (pubKeys.size === 0) return;
    const prefix = this.layoutCacheKeyPrefix;
    for (const pk of pubKeys) {
      this.graphHints.delete(pk);
      if (!prefix) continue;
      const sumKey = `${prefix}:${pk}`;
      this.summaryCache.delete(sumKey);
      this.inFlightSummaries.delete(sumKey);
      const relPrefix = `${prefix}:${pk}:`;
      for (const k of this.firstRelationsCache.keys()) {
        if (k.startsWith(relPrefix)) this.firstRelationsCache.delete(k);
      }
      for (const k of this.inFlightRelations) {
        if (k.startsWith(relPrefix)) this.inFlightRelations.delete(k);
      }
    }
  }

  private rememberKnownProfile(entry: Partial<ProfileEntry> & { pubKey: string }): void {
    const pk = entry.pubKey?.toLowerCase();
    if (!pk) return;
    if (!entry.name && !entry.nip05 && !entry.picture && !entry.about && !entry.website) return;
    const prev = this.knownProfiles.get(pk);
    const merged: ProfileEntry = {
      pubKey: pk,
      name: entry.name || prev?.name || "",
      nip05: entry.nip05 ?? prev?.nip05,
      picture: entry.picture ?? prev?.picture,
      about: entry.about ?? prev?.about,
      website: entry.website ?? prev?.website,
    };
    if (!prev && this.knownProfiles.size >= 16_000) {
      const oldest = this.knownProfiles.keys().next().value;
      if (oldest !== undefined) this.knownProfiles.delete(oldest);
    }
    this.knownProfiles.set(pk, merged);
  }

  private rememberGraphHint(pubKey: string, hint: KnownGraphHint): void {
    const pk = pubKey?.toLowerCase();
    if (!pk || !this.layoutCacheKeyPrefix) return;
    const prev = this.graphHints.get(pk);
    const merged: KnownGraphHint = {
      distance: hint.distance ?? prev?.distance,
      followedByFriendsCount: hint.followedByFriendsCount ?? prev?.followedByFriendsCount,
      followingCount: hint.followingCount ?? prev?.followingCount,
      followerCount: hint.followerCount ?? prev?.followerCount,
    };
    if (!prev && this.graphHints.size >= 16_000) {
      const oldest = this.graphHints.keys().next().value;
      if (oldest !== undefined) this.graphHints.delete(oldest);
    }
    this.graphHints.set(pk, merged);
  }

  /**
   * Synchronous best-known graph relationship hints (distance, mutual count, follow/follower counts)
   * collected from cached summaries, strips, search hits, and the active visual subgraph so
   * ProfileCard renders distance badges and button states on Frame 0 without layout shift.
   */
  getKnownGraphHint(pubKey: string): KnownGraphHint | undefined {
    const pk = pubKey.toLowerCase();
    const cachedSummary = this.getCachedProfileSummary(pk);
    if (cachedSummary) {
      return {
        distance: cachedSummary.distance,
        followedByFriendsCount: cachedSummary.followedByFriendsCount,
        followingCount: cachedSummary.followingCount,
        followerCount: cachedSummary.followerCount,
      };
    }
    const hint = this.graphHints.get(pk);
    const vsp = this.visualSubgraphProfiles;
    const idx = vsp?.indexByPubKey.get(pk);
    if (idx === undefined && !hint) return undefined;
    if (idx === undefined) return hint;
    const vgDist = vsp!.distances[idx];
    const vgMutual = vsp!.mutualFriendCounts[idx];
    const vgFollowing = vsp!.followingCounts[idx];
    const vgFollower = vsp!.followerCounts[idx];
    if (!hint) {
      return {
        distance: vgDist,
        followedByFriendsCount: vgMutual,
        followingCount: vgFollowing,
        followerCount: vgFollower,
      };
    }
    return {
      distance: hint.distance ?? vgDist,
      followedByFriendsCount: hint.followedByFriendsCount ?? vgMutual,
      followingCount: hint.followingCount ?? vgFollowing,
      followerCount: hint.followerCount ?? vgFollower,
    };
  }

  /**
   * Per-session random shuffle seed for a user's initial Following strip so pointerdown/hover
   * prefetching warms the exact first page that ProfileCard will request on mount while still
   * shuffling freshly across sessions.
   */
  getDefaultFollowingSeed(pubKey: string): number {
    const pk = pubKey.toLowerCase();
    let seed = this.defaultFollowingSeeds.get(pk);
    if (seed === undefined) {
      if (this.defaultFollowingSeeds.size >= 256) {
        const oldest = this.defaultFollowingSeeds.keys().next().value;
        if (oldest !== undefined) this.defaultFollowingSeeds.delete(oldest);
      }
      seed = randomNonZeroSeed();
      this.defaultFollowingSeeds.set(pk, seed);
    }
    return seed;
  }

  getCachedProfile(pubKey: string): ProfileEntry | undefined {
    return this.liveProfiles.get(pubKey.toLowerCase());
  }

  /**
   * Synchronous best-known profile lookup across live kind 0 updates, recently fetched
   * summaries/strips/search results, and the active visual graph payload.
   */
  getKnownProfile(pubKey: string): ProfileEntry | undefined {
    const pk = pubKey.toLowerCase();
    const live = this.liveProfiles.get(pk);
    const known = this.knownProfiles.get(pk);
    let vg: ProfileEntry | undefined;
    const vsp = this.visualSubgraphProfiles;
    if (vsp) {
      const idx = vsp.indexByPubKey.get(pk);
      if (idx !== undefined) {
        const name = vsp.names[idx] || "";
        const nip05 = vsp.nip05s[idx] || undefined;
        const picture = vsp.pictures[idx];
        if (name || nip05 || picture) {
          vg = { pubKey: pk, name, nip05, picture };
        }
      }
    }
    if (!live && !known && !vg) return undefined;
    if (live && !known && !vg) return live;
    if (!live && known && !vg) return known;
    if (!live && !known && vg) return vg;
    return {
      pubKey: pk,
      name: live?.name || known?.name || vg?.name || "",
      nip05: live?.nip05 ?? known?.nip05 ?? vg?.nip05,
      picture: live?.picture ?? known?.picture ?? vg?.picture,
      about: live?.about ?? known?.about,
      website: live?.website ?? known?.website,
    };
  }

  getCachedProfileSummary(pubKey: string): ProfileSummary | undefined {
    if (!this.layoutCacheKeyPrefix) return undefined;
    return this.summaryCache.get(`${this.layoutCacheKeyPrefix}:${pubKey.toLowerCase()}`);
  }

  prefetchProfileSummary(pubKey: string): void {
    if (!this.currentStatus.ready || !this.layoutCacheKeyPrefix) return;
    const pk = pubKey.toLowerCase();
    const cacheKey = `${this.layoutCacheKeyPrefix}:${pk}`;
    if (this.summaryCache.has(cacheKey) || this.inFlightSummaries.has(cacheKey)) return;
    void this.getProfileSummary(pk).catch(() => {});
  }

  /**
   * Warm ProfileSummary and the first avatar strips on hover or touch pointerdown so
   * ProfileCard opens on Frame 0 with counts, badges, and strip avatars already cached.
   */
  prefetchProfileCard(pubKey: string): void {
    if (!this.currentStatus.ready || !this.layoutCacheKeyPrefix) return;
    const pk = pubKey.toLowerCase();
    this.prefetchProfileSummary(pk);
    const seed = this.getDefaultFollowingSeed(pk);
    const rootPk = this.currentStatus.root.toLowerCase();
    if (pk === rootPk) {
      this.prefetchFirstDistancePage(1, false, seed);
      this.prefetchFirstDistancePage(2, false, 0);
      this.prefetchFirstDistancePage(3, false, 0);
      this.prefetchFirstRelationsPage(pk, "followers", 0);
    } else {
      this.prefetchFirstRelationsPage(pk, "following", seed);
      this.prefetchFirstRelationsPage(pk, "followers", 0);
    }
  }

  private prefetchFirstRelationsPage(
    pubKey: string,
    relation: RelationKind,
    shuffleSeed: number
  ): void {
    const prefix = this.layoutCacheKeyPrefix;
    if (!prefix) return;
    const key = `${prefix}:${pubKey}:${relation}:${shuffleSeed}`;
    if (this.firstRelationsCache.has(key) || this.inFlightRelations.has(key)) return;
    this.inFlightRelations.add(key);
    void this.getRelationsPage(pubKey, relation, 0, 32, shuffleSeed)
      .catch(() => {})
      .finally(() => {
        this.inFlightRelations.delete(key);
      });
  }

  private prefetchFirstDistancePage(
    distance: number,
    andAbove: boolean,
    shuffleSeed: number
  ): void {
    const prefix = this.layoutCacheKeyPrefix;
    if (!prefix) return;
    const key = `${prefix}:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}`;
    if (this.firstDistancePageCache.has(key) || this.inFlightDistancePages.has(key)) return;
    this.inFlightDistancePages.add(key);
    void this.getDistanceUsersPage(distance, 0, 24, shuffleSeed, andAbove)
      .catch(() => {})
      .finally(() => {
        this.inFlightDistancePages.delete(key);
      });
  }

  getCachedFirstRelationsPage(
    pubKey: string,
    relation: RelationKind,
    shuffleSeed = 0
  ): RelationsPage | undefined {
    if (!this.layoutCacheKeyPrefix) return undefined;
    return this.firstRelationsCache.get(
      `${this.layoutCacheKeyPrefix}:${pubKey.toLowerCase()}:${relation}:${shuffleSeed}`
    );
  }

  getCachedFirstDistancePage(
    distance: number,
    andAbove = false,
    shuffleSeed = 0
  ): RelationsPage | undefined {
    if (!this.layoutCacheKeyPrefix) return undefined;
    return this.firstDistancePageCache.get(
      `${this.layoutCacheKeyPrefix}:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}`
    );
  }

  getCachedExploreSummary(): ExploreBucket[] | undefined {
    if (!this.layoutCacheKeyPrefix) return undefined;
    if (this.exploreSummaryCache) return this.exploreSummaryCache;
    if (this.currentStatus.ready) {
      const derived = deriveExploreBucketsFromSizeByDistance(this.currentStatus.stats.sizeByDistance);
      if (derived.length > 0) return derived;
    }
    return undefined;
  }

  private call<T>(
    payload: Record<string, unknown>,
    transfer?: Transferable[],
    onProgress?: (stage: string, progress: number) => void
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        onProgress,
      });
      this.worker.postMessage({ id, ...payload }, transfer ?? []);
    });
  }

  ensureInitialized(root: string): Promise<GraphStatusSnapshot> {
    if (this.initStarted) {
      return Promise.resolve(this.currentStatus);
    }
    this.initStarted = true;
    const base = import.meta.env.BASE_URL || "/";
    const expandedUrl = new URL(
      `${base.endsWith("/") ? base : base + "/"}${expandedMeta.filename}`,
      window.location.href
    ).toString();
    const resolvedMobile = new URL(mobileGraphUrl, window.location.href).toString();
    const resolvedProfiles = new URL(profileDataUrl, window.location.href).toString();
    const hashtreeIndexRef =
      (import.meta.env.VITE_PROFILE_SEARCH_INDEX ?? import.meta.env.VITE_PROFILE_SEARCH_NHASH ?? null) as
        | string
        | null;
    const blossomServersRaw = (import.meta.env.VITE_BLOSSOM_SERVERS ?? null) as string | null;

    return this.call<GraphStatusSnapshot>({
      type: "init",
      config: {
        root,
        expandedUrl,
        mobileUrl: resolvedMobile,
        profileDataUrl: resolvedProfiles,
        hashtreeIndexRef,
        blossomServersRaw,
        includeOvermuted: settingsStore.getState().showOvermuted,
      },
    });
  }

  setRoot(root: string): Promise<GraphStatusSnapshot> {
    return this.call({ type: "setRoot", root });
  }

  setIncludeOvermuted(includeOvermuted: boolean): Promise<GraphStatusSnapshot> {
    return this.call({ type: "setIncludeOvermuted", includeOvermuted });
  }

  getProfileSummary(pubKey: string): Promise<ProfileSummary> {
    const pk = pubKey.toLowerCase();
    const prefix = this.layoutCacheKeyPrefix;
    const cacheKey = `${prefix}:${pk}`;
    const inFlight = prefix ? this.inFlightSummaries.get(cacheKey) : undefined;
    if (inFlight) return inFlight;

    const promise = this.call<ProfileSummary>({ type: "getProfileSummary", pubKey: pk })
      .then((res) => {
        this.rememberKnownProfile(res.profile);
        this.rememberGraphHint(res.pubKey, {
          distance: res.distance,
          followedByFriendsCount: res.followedByFriendsCount,
          followingCount: res.followingCount,
          followerCount: res.followerCount,
        });
        for (const f of res.followedByFriends) this.rememberKnownProfile(f);
        for (const m of res.mutedByFriends) this.rememberKnownProfile(m);
        if (prefix && prefix === this.layoutCacheKeyPrefix) {
          if (this.summaryCache.size >= 128) {
            const oldest = this.summaryCache.keys().next().value;
            if (oldest !== undefined) this.summaryCache.delete(oldest);
          }
          this.summaryCache.set(cacheKey, res);
        }
        return res;
      })
      .finally(() => {
        if (prefix) this.inFlightSummaries.delete(cacheKey);
      });

    if (prefix) {
      this.inFlightSummaries.set(cacheKey, promise);
    }
    return promise;
  }

  async getRelationsPage(
    pubKey: string,
    relation: RelationKind,
    offset = 0,
    limit = 32,
    shuffleSeed = 0
  ): Promise<RelationsPage> {
    const pk = pubKey.toLowerCase();
    const prefix = this.layoutCacheKeyPrefix;
    const res = await this.call<RelationsPage>({
      type: "getRelationsPage",
      pubKey: pk,
      relation,
      offset,
      limit,
      shuffleSeed,
    });
    for (const item of res.items) {
      this.rememberKnownProfile(item);
      this.rememberGraphHint(item.pubKey, {
        distance: item.distance,
        followedByFriendsCount: item.followedByFriendsCount,
        followerCount: item.followerCount,
      });
    }
    if (offset === 0 && prefix && prefix === this.layoutCacheKeyPrefix) {
      if (this.firstRelationsCache.size >= 96) {
        const oldest = this.firstRelationsCache.keys().next().value;
        if (oldest !== undefined) this.firstRelationsCache.delete(oldest);
      }
      this.firstRelationsCache.set(`${prefix}:${pk}:${relation}:${shuffleSeed}`, res);
    }
    return res;
  }

  async getDistanceUsersPage(
    distance: number,
    offset = 0,
    limit = 24,
    shuffleSeed = 0,
    andAbove = false
  ): Promise<RelationsPage> {
    const prefix = this.layoutCacheKeyPrefix;
    const res = await this.call<RelationsPage>({
      type: "getDistanceUsersPage",
      distance,
      andAbove,
      offset,
      limit,
      shuffleSeed,
    });
    for (const item of res.items) {
      this.rememberKnownProfile(item);
      this.rememberGraphHint(item.pubKey, {
        distance: item.distance,
        followedByFriendsCount: item.followedByFriendsCount,
        followerCount: item.followerCount,
      });
    }
    if (offset === 0 && prefix && prefix === this.layoutCacheKeyPrefix) {
      if (this.firstDistancePageCache.size >= 48) {
        const oldest = this.firstDistancePageCache.keys().next().value;
        if (oldest !== undefined) this.firstDistancePageCache.delete(oldest);
      }
      this.firstDistancePageCache.set(
        `${prefix}:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}`,
        res
      );
    }
    return res;
  }

  async getExploreSummary(sampleCount = 4, reshuffle = false): Promise<ExploreBucket[]> {
    const prefix = this.layoutCacheKeyPrefix;
    const res = await this.call<ExploreBucket[]>({
      type: "getExploreSummary",
      sampleCount,
      reshuffle,
    });
    for (const b of res) {
      for (const s of b.samples) this.rememberKnownProfile(s);
    }
    if (sampleCount === 0 && !reshuffle && prefix && prefix === this.layoutCacheKeyPrefix) {
      this.exploreSummaryCache = res;
    }
    return res;
  }

  async search(query: string, limit = 10): Promise<SearchHit[]> {
    const hits = await this.call<SearchHit[]>({ type: "search", query, limit });
    for (const h of hits) {
      this.rememberKnownProfile(h);
      this.rememberGraphHint(h.pubKey, {
        distance: h.distance,
        followedByFriendsCount: h.followedByFriendsCount,
        followerCount: h.followerCount,
      });
    }
    return hits;
  }

  async extractVisualSubgraph(
    options: VisualSubgraphOptions,
    onProgress?: (stage: string, progress: number) => void
  ): Promise<VisualGraphPayload> {
    const payload = await this.call<VisualGraphPayload>(
      { type: "extractVisualSubgraph", options },
      undefined,
      onProgress
    );
    const indexByPubKey = new Map<string, number>();
    const checked = payload.profileChecked;
    for (let i = 0; i < payload.pubKeys.length; i++) {
      const pk = payload.pubKeys[i].toLowerCase();
      indexByPubKey.set(pk, i);
      const live = this.liveProfiles.get(pk);
      if (live) {
        if (live.name) payload.names[i] = live.name;
        if (live.nip05) payload.nip05s[i] = live.nip05;
        if (live.picture) payload.pictures[i] = live.picture;
        if (checked) checked[i] = 1;
      }
      if (checked) {
        if (checked[i] === 1) {
          if (this.recentlyCheckedPubKeys.size < 20_000) {
            this.recentlyCheckedPubKeys.add(pk);
          }
        } else if (this.recentlyCheckedPubKeys.has(pk)) {
          checked[i] = 1;
        }
      }
    }
    payload.pubKeyToIndex = indexByPubKey;
    this.visualSubgraphProfiles = {
      indexByPubKey,
      names: payload.names,
      nip05s: payload.nip05s,
      pictures: payload.pictures,
      distances: payload.distances,
      followingCounts: payload.followingCounts,
      followerCounts: payload.followerCounts,
      mutualFriendCounts: payload.mutualFriendCounts,
    };
    return payload;
  }

  loadFullSnapshot(includeProfiles = true): Promise<GraphStatusSnapshot> {
    return this.call({ type: "loadFullSnapshot", includeProfiles });
  }

  loadFullProfiles(): Promise<GraphStatusSnapshot> {
    return this.call({ type: "loadFullProfiles" });
  }

  loadPreset(tier: "expanded" | "mobile"): Promise<GraphStatusSnapshot> {
    return this.call({ type: "loadPreset", tier });
  }

  loadBinary(buffer: ArrayBuffer, merge: boolean, label: string): Promise<GraphStatusSnapshot> {
    return this.call({ type: "loadBinary", buffer, merge, label }, [buffer]);
  }

  exportBinary(): Promise<ArrayBuffer> {
    return this.call({ type: "exportBinary" });
  }

  async applyEvents(events: NostrListEvent[], refreshLayout = false): Promise<boolean> {
    const changed = await this.call<boolean>({ type: "applyEvents", events, refreshLayout });
    if (changed && events.length > 0) {
      const affected = new Set<string>();
      for (const ev of events) {
        if (ev.pubkey) affected.add(ev.pubkey.toLowerCase());
      }
      if (!refreshLayout) {
        this.invalidatePubKeyListCaches(affected);
      }
      for (const fn of this.listUpdateListeners) fn(affected);
    }
    return changed;
  }

  async applyEventsWithDiffs(
    events: NostrListEvent[],
    refreshLayout = false
  ): Promise<ApplyEventsDiffResult> {
    const res = await this.call<ApplyEventsDiffResult>({
      type: "applyEventsWithDiffs",
      events,
      refreshLayout,
    });
    if (res.changed && events.length > 0) {
      const affected = new Set<string>();
      for (const ev of events) {
        if (ev.pubkey) affected.add(ev.pubkey.toLowerCase());
      }
      for (const d of res.diffs) {
        if (d.targetPubKey) affected.add(d.targetPubKey.toLowerCase());
      }
      if (!refreshLayout) {
        this.invalidatePubKeyListCaches(affected);
      }
      for (const fn of this.listUpdateListeners) fn(affected);
    }
    return res;
  }

  upsertProfile(profile: ProfileEntry): Promise<boolean> {
    const pk = profile.pubKey.toLowerCase();
    const prev = this.liveProfiles.get(pk);
    const merged: ProfileEntry = {
      pubKey: pk,
      name: profile.name || prev?.name || "",
      nip05: profile.nip05 ?? prev?.nip05,
      picture: profile.picture ?? prev?.picture,
      about: profile.about ?? prev?.about,
      website: profile.website ?? prev?.website,
    };
    if (!prev && this.liveProfiles.size >= 12_000) {
      const oldest = this.liveProfiles.keys().next().value;
      if (oldest !== undefined) this.liveProfiles.delete(oldest);
    }
    this.liveProfiles.set(pk, merged);
    this.rememberKnownProfile(merged);
    if (this.layoutCacheKeyPrefix) {
      const cacheKey = `${this.layoutCacheKeyPrefix}:${pk}`;
      const cachedSummary = this.summaryCache.get(cacheKey);
      if (cachedSummary) {
        this.summaryCache.set(cacheKey, {
          ...cachedSummary,
          profile: {
            ...cachedSummary.profile,
            name: merged.name || cachedSummary.profile.name,
            nip05: merged.nip05 ?? cachedSummary.profile.nip05,
            picture: merged.picture ?? cachedSummary.profile.picture,
            about: merged.about ?? cachedSummary.profile.about,
            website: merged.website ?? cachedSummary.profile.website,
          },
        });
      }
    }
    for (const fn of this.profileListeners) fn(merged);
    return this.call({ type: "upsertProfile", profile: merged });
  }

  isProfileRecentlyChecked(pubKey: string): boolean {
    const pk = pubKey.toLowerCase();
    return this.liveProfiles.has(pk) || this.recentlyCheckedPubKeys.has(pk);
  }

  markProfilesChecked(pubKeys: readonly string[]): void {
    const fresh: string[] = [];
    for (let i = 0; i < pubKeys.length; i++) {
      const pk = pubKeys[i]?.trim().toLowerCase();
      if (!pk || this.recentlyCheckedPubKeys.has(pk)) continue;
      if (this.recentlyCheckedPubKeys.size >= 20_000) {
        const oldest = this.recentlyCheckedPubKeys.values().next().value;
        if (oldest !== undefined) this.recentlyCheckedPubKeys.delete(oldest);
      }
      this.recentlyCheckedPubKeys.add(pk);
      fresh.push(pk);
    }
    if (fresh.length > 0) {
      void this.call({ type: "markProfilesChecked", pubKeys: fresh }).catch(() => {});
    }
  }

  async getTopProfiles(ranking: TopProfileRanking, limit = 15): Promise<TopProfileItem[]> {
    const items = await this.call<TopProfileItem[]>({ type: "getTopProfiles", ranking, limit });
    for (const item of items) this.rememberKnownProfile(item);
    return items;
  }

  getFollowingPubKeys(pubKey: string): Promise<string[]> {
    return this.call({ type: "getFollowingPubKeys", pubKey: pubKey.toLowerCase() });
  }

  getSpotlightConnections(pubKey: string, maxTotal?: number): Promise<SpotlightConnectionsResult> {
    return this.call({
      type: "getSpotlightConnections",
      pubKey: pubKey.toLowerCase(),
      maxTotal,
    });
  }

  /**
   * Batch-filter pubkeys to those reachable in the current root's social graph
   * (within `maxDistance`, excluding muted/overmuted unless `showOvermuted` is on).
   */
  async filterSocialGraphPubKeys(
    pubKeys: readonly string[],
    maxDistance = 5
  ): Promise<Set<string>> {
    const allowed = new Set<string>();
    const unknown: string[] = [];
    const seenUnknown = new Set<string>();
    const prefix = this.cacheKeyPrefix;

    for (const rawPk of pubKeys) {
      const pk = rawPk?.trim().toLowerCase();
      if (!pk) continue;
      if (prefix) {
        const cached = this.socialGraphMemberCache.get(`${prefix}:${maxDistance}:${pk}`);
        if (cached !== undefined) {
          if (cached) allowed.add(pk);
          continue;
        }
      }
      if (!seenUnknown.has(pk)) {
        seenUnknown.add(pk);
        unknown.push(pk);
      }
    }

    if (unknown.length === 0) return allowed;

    const acceptedList = await this.call<string[]>({
      type: "filterSocialGraphPubKeys",
      pubKeys: unknown,
      maxDistance,
    });
    const acceptedSet = new Set(acceptedList);
    for (const pk of acceptedSet) allowed.add(pk);

    if (prefix && prefix === this.cacheKeyPrefix) {
      for (const pk of unknown) {
        if (this.socialGraphMemberCache.size >= 4096) {
          const oldest = this.socialGraphMemberCache.keys().next().value;
          if (oldest !== undefined) this.socialGraphMemberCache.delete(oldest);
        }
        this.socialGraphMemberCache.set(`${prefix}:${maxDistance}:${pk}`, acceptedSet.has(pk));
      }
    }
    return allowed;
  }

  recalculateDistances(): Promise<GraphStatusSnapshot> {
    return this.call({ type: "recalculateDistances" });
  }

  clearCache(): Promise<boolean> {
    this.liveProfiles.clear();
    this.knownProfiles.clear();
    this.recentlyCheckedPubKeys.clear();
    return this.call({ type: "clearCache" });
  }

  cancelDownload(): Promise<boolean> {
    return this.call({ type: "cancelDownload" });
  }
}

export const graphClient = new GraphWorkerClient();
