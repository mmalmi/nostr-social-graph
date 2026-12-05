/// <reference types="vite/client" />
import mobileGraphUrl from "../../../data/socialGraph.bin?url";
import profileDataUrl from "../../../data/profileData.json?url";
import expandedMeta from "../utils/expandedGraphMeta.json";
import type {
  ExploreBucket,
  GraphStatusSnapshot,
  NostrListEvent,
  ProfileEntry,
  ProfileSummary,
  RelationKind,
  RelationsPage,
  SearchHit,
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
  };
  private initStarted = false;

  constructor() {
    this.worker = new Worker(new URL("./graphWorker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if ("status" in msg) {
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
      },
    });
  }

  setRoot(root: string): Promise<GraphStatusSnapshot> {
    return this.call({ type: "setRoot", root });
  }

  getProfileSummary(pubKey: string): Promise<ProfileSummary> {
    return this.call({ type: "getProfileSummary", pubKey });
  }

  getRelationsPage(
    pubKey: string,
    relation: RelationKind,
    offset = 0,
    limit = 32
  ): Promise<RelationsPage> {
    return this.call({ type: "getRelationsPage", pubKey, relation, offset, limit });
  }

  getExploreSummary(sampleCount = 4, reshuffle = false): Promise<ExploreBucket[]> {
    return this.call({ type: "getExploreSummary", sampleCount, reshuffle });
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

  applyEvents(events: NostrListEvent[]): Promise<boolean> {
    return this.call({ type: "applyEvents", events });
  }

  upsertProfile(profile: ProfileEntry): Promise<boolean> {
    const normalized: ProfileEntry = {
      ...profile,
      pubKey: profile.pubKey.toLowerCase(),
    };
    for (const fn of this.profileListeners) fn(normalized);
    return this.call({ type: "upsertProfile", profile: normalized });
  }

  cancelDownload(): Promise<boolean> {
    return this.call({ type: "cancelDownload" });
  }
}

export const graphClient = new GraphWorkerClient();
