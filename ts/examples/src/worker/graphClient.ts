/// <reference types="vite/client" />
import mobileGraphUrl from "../../../data/socialGraph.bin?url";
import profileDataUrl from "../../../data/profileData.json?url";
import expandedMeta from "../utils/expandedGraphMeta.json";
import { settingsStore } from "../utils/settings";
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

class GraphWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private listeners = new Set<Listener>();
  private profileListeners = new Set<ProfileListener>();
  private liveProfiles = new Map<string, ProfileEntry>();
  private summaryCache = new Map<string, ProfileSummary>();
  private firstRelationsCache = new Map<string, RelationsPage>();
  private firstDistancePageCache = new Map<string, RelationsPage>();
  private exploreSummaryCache: ExploreBucket[] | null = null;
  private socialGraphMemberCache = new Map<string, boolean>();
  private cacheKeyPrefix = "";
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
        if (nextPrefix !== this.cacheKeyPrefix) {
          this.cacheKeyPrefix = nextPrefix;
          this.summaryCache.clear();
          this.firstRelationsCache.clear();
          this.firstDistancePageCache.clear();
          this.exploreSummaryCache = null;
          this.socialGraphMemberCache.clear();
        }
        this.currentStatus = msg.status;
        for (const fn of this.listeners) fn(msg.status);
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

  getCachedProfile(pubKey: string): ProfileEntry | undefined {
    return this.liveProfiles.get(pubKey.toLowerCase());
  }

  getCachedProfileSummary(pubKey: string): ProfileSummary | undefined {
    if (!this.cacheKeyPrefix) return undefined;
    return this.summaryCache.get(`${this.cacheKeyPrefix}:${pubKey.toLowerCase()}`);
  }

  getCachedFirstRelationsPage(pubKey: string, relation: RelationKind): RelationsPage | undefined {
    if (!this.cacheKeyPrefix) return undefined;
    return this.firstRelationsCache.get(`${this.cacheKeyPrefix}:${pubKey.toLowerCase()}:${relation}`);
  }

  getCachedFirstDistancePage(distance: number, andAbove = false): RelationsPage | undefined {
    if (!this.cacheKeyPrefix) return undefined;
    return this.firstDistancePageCache.get(
      `${this.cacheKeyPrefix}:${distance}:${andAbove ? "plus" : "eq"}`
    );
  }

  getCachedExploreSummary(): ExploreBucket[] | undefined {
    if (!this.cacheKeyPrefix || !this.exploreSummaryCache) return undefined;
    return this.exploreSummaryCache;
  }

  private call<T>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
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

  async getProfileSummary(pubKey: string): Promise<ProfileSummary> {
    const pk = pubKey.toLowerCase();
    const prefix = this.cacheKeyPrefix;
    const res = await this.call<ProfileSummary>({ type: "getProfileSummary", pubKey: pk });
    if (prefix && prefix === this.cacheKeyPrefix) {
      if (this.summaryCache.size >= 64) {
        const oldest = this.summaryCache.keys().next().value;
        if (oldest !== undefined) this.summaryCache.delete(oldest);
      }
      this.summaryCache.set(`${prefix}:${pk}`, res);
    }
    return res;
  }

  async getRelationsPage(
    pubKey: string,
    relation: RelationKind,
    offset = 0,
    limit = 32,
    shuffleSeed = 0
  ): Promise<RelationsPage> {
    const pk = pubKey.toLowerCase();
    const prefix = this.cacheKeyPrefix;
    const res = await this.call<RelationsPage>({
      type: "getRelationsPage",
      pubKey: pk,
      relation,
      offset,
      limit,
      shuffleSeed,
    });
    if (offset === 0 && shuffleSeed === 0 && prefix && prefix === this.cacheKeyPrefix) {
      if (this.firstRelationsCache.size >= 64) {
        const oldest = this.firstRelationsCache.keys().next().value;
        if (oldest !== undefined) this.firstRelationsCache.delete(oldest);
      }
      this.firstRelationsCache.set(`${prefix}:${pk}:${relation}`, res);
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
    const prefix = this.cacheKeyPrefix;
    const res = await this.call<RelationsPage>({
      type: "getDistanceUsersPage",
      distance,
      andAbove,
      offset,
      limit,
      shuffleSeed,
    });
    if (offset === 0 && shuffleSeed === 0 && prefix && prefix === this.cacheKeyPrefix) {
      if (this.firstDistancePageCache.size >= 32) {
        const oldest = this.firstDistancePageCache.keys().next().value;
        if (oldest !== undefined) this.firstDistancePageCache.delete(oldest);
      }
      this.firstDistancePageCache.set(
        `${prefix}:${distance}:${andAbove ? "plus" : "eq"}`,
        res
      );
    }
    return res;
  }

  async getExploreSummary(sampleCount = 4, reshuffle = false): Promise<ExploreBucket[]> {
    const prefix = this.cacheKeyPrefix;
    const res = await this.call<ExploreBucket[]>({
      type: "getExploreSummary",
      sampleCount,
      reshuffle,
    });
    if (sampleCount === 0 && !reshuffle && prefix && prefix === this.cacheKeyPrefix) {
      this.exploreSummaryCache = res;
    }
    return res;
  }

  search(query: string, limit = 10): Promise<SearchHit[]> {
    return this.call({ type: "search", query, limit });
  }

  extractVisualSubgraph(options: VisualSubgraphOptions): Promise<VisualGraphPayload> {
    return this.call({ type: "extractVisualSubgraph", options });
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

  applyEvents(events: NostrListEvent[], refreshLayout = false): Promise<boolean> {
    return this.call({ type: "applyEvents", events, refreshLayout });
  }

  applyEventsWithDiffs(
    events: NostrListEvent[],
    refreshLayout = false
  ): Promise<ApplyEventsDiffResult> {
    return this.call({ type: "applyEventsWithDiffs", events, refreshLayout });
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
    if (!prev && this.liveProfiles.size >= 2_000) {
      const oldest = this.liveProfiles.keys().next().value;
      if (oldest !== undefined) this.liveProfiles.delete(oldest);
    }
    this.liveProfiles.set(pk, merged);
    for (const fn of this.profileListeners) fn(merged);
    return this.call({ type: "upsertProfile", profile: merged });
  }

  getTopProfiles(ranking: TopProfileRanking, limit = 15): Promise<TopProfileItem[]> {
    return this.call({ type: "getTopProfiles", ranking, limit });
  }

  getFollowingPubKeys(pubKey: string): Promise<string[]> {
    return this.call({ type: "getFollowingPubKeys", pubKey: pubKey.toLowerCase() });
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
    return this.call({ type: "clearCache" });
  }

  cancelDownload(): Promise<boolean> {
    return this.call({ type: "cancelDownload" });
  }
}

export const graphClient = new GraphWorkerClient();
