import { isValidCurrency, type ExchangeRateCurrency } from "./exchangeRates";

export const SETTINGS_STORAGE_KEY = "iris.graph.settings.v1";

export const DEFAULT_GRAPH_RELAYS = [
  "wss://relay.snort.social",
  "wss://relay.primal.net",
  "wss://relay.ditto.pub",
  "wss://relay.damus.io",
  "wss://temp.iris.to",
  "wss://nos.lol",
] as const;

export type GraphDisplayColorMode = "clusters" | "distance";

export const INFINITE_GRAPH_DISTANCE = 1000;
export const VALID_GRAPH_DISTANCES = new Set([1, 2, 3, 4, INFINITE_GRAPH_DISTANCE]);
export const INFINITE_GRAPH_NODE_LIMIT = 0;
export const GRAPH_NODE_LIMIT_OPTIONS = [
  1000,
  10000,
  50000,
  100000,
  500000,
  INFINITE_GRAPH_NODE_LIMIT,
] as const;
export const VALID_GRAPH_NODE_LIMITS = new Set<number>(GRAPH_NODE_LIMIT_OPTIONS);
export const INFINITE_GRAPH_MAX_CLUSTERS = 0;
export const DEFAULT_GRAPH_MAX_CLUSTERS = 25;
export const GRAPH_MAX_CLUSTERS_OPTIONS = [
  10,
  25,
  50,
  100,
  INFINITE_GRAPH_MAX_CLUSTERS,
] as const;
export const VALID_GRAPH_MAX_CLUSTERS = new Set<number>(GRAPH_MAX_CLUSTERS_OPTIONS);

export function defaultGraphNodeLimit(env?: {
  innerWidth?: number;
  hardwareConcurrency?: number;
  deviceMemory?: number;
}): number {
  const width = env?.innerWidth ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
  const cores =
    env?.hardwareConcurrency ??
    (typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined);
  const memory =
    env?.deviceMemory ??
    (typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined);

  if (memory !== undefined && memory <= 2) {
    return 10000;
  }
  if (width < 768) {
    if ((memory !== undefined && memory <= 4) || (cores !== undefined && cores <= 2)) {
      return 10000;
    }
    return 50000;
  }
  if ((memory !== undefined && memory <= 4) || (cores !== undefined && cores <= 2)) {
    return 50000;
  }
  return 100000;
}

export interface GraphAppSettings {
  relays: string[];
  disabledRelays: string[];
  enableP2P: boolean;
  refreshProfiles: boolean;
  relayGraphUpdates: boolean;
  showMutes: boolean;
  showOvermuted: boolean;
  showAvatars: boolean;
  showClusterLabels: boolean;
  graphMaxDistance: number;
  graphNodeLimit: number | null;
  graphMaxClusters: number;
  graphColorMode: GraphDisplayColorMode;
  graphIs3D: boolean;
  graph3DFlyMode: boolean;
  primaryCurrency: ExchangeRateCurrency;
  defaultZapSats: number;
  defaultZapComment: string;
  liveEnabled: boolean;
  liveFeedOpen: boolean | null;
}

export const DEFAULT_APP_SETTINGS: GraphAppSettings = {
  relays: [...DEFAULT_GRAPH_RELAYS],
  disabledRelays: [],
  enableP2P: true,
  refreshProfiles: true,
  relayGraphUpdates: true,
  showMutes: false,
  showOvermuted: false,
  showAvatars: true,
  showClusterLabels: false,
  graphMaxDistance: INFINITE_GRAPH_DISTANCE,
  graphNodeLimit: null,
  graphMaxClusters: DEFAULT_GRAPH_MAX_CLUSTERS,
  graphColorMode: "clusters",
  graphIs3D: false,
  graph3DFlyMode: false,
  primaryCurrency: "USD",
  defaultZapSats: 0,
  defaultZapComment: "",
  liveEnabled: true,
  liveFeedOpen: null,
};

export function normalizeRelayUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `wss://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function normalizeRelayList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    const norm = normalizeRelayUrl(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function normalizeAppSettings(raw: unknown): GraphAppSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneSettings(DEFAULT_APP_SETTINGS);
  }
  const obj = raw as Partial<GraphAppSettings>;
  const relays =
    obj.relays === undefined ? [...DEFAULT_GRAPH_RELAYS] : normalizeRelayList(obj.relays);
  const relaySet = new Set(relays);
  const disabledRelays = normalizeRelayList(obj.disabledRelays).filter((u) => relaySet.has(u));
  const graphMaxDistance =
    typeof obj.graphMaxDistance === "number" && VALID_GRAPH_DISTANCES.has(obj.graphMaxDistance)
      ? obj.graphMaxDistance
      : DEFAULT_APP_SETTINGS.graphMaxDistance;
  const graphNodeLimit =
    typeof obj.graphNodeLimit === "number" && VALID_GRAPH_NODE_LIMITS.has(obj.graphNodeLimit)
      ? obj.graphNodeLimit
      : null;
  const graphMaxClusters =
    typeof obj.graphMaxClusters === "number" && VALID_GRAPH_MAX_CLUSTERS.has(obj.graphMaxClusters)
      ? obj.graphMaxClusters
      : DEFAULT_APP_SETTINGS.graphMaxClusters;
  const graphColorMode: GraphDisplayColorMode =
    obj.graphColorMode === "distance" || obj.graphColorMode === "clusters"
      ? obj.graphColorMode
      : DEFAULT_APP_SETTINGS.graphColorMode;
  const primaryCurrency: ExchangeRateCurrency = isValidCurrency(obj.primaryCurrency)
    ? obj.primaryCurrency
    : DEFAULT_APP_SETTINGS.primaryCurrency;
  const defaultZapSats =
    typeof obj.defaultZapSats === "number" &&
    Number.isSafeInteger(obj.defaultZapSats) &&
    obj.defaultZapSats >= 0 &&
    obj.defaultZapSats <= 10_000_000
      ? obj.defaultZapSats
      : 0;
  const defaultZapComment =
    typeof obj.defaultZapComment === "string" ? obj.defaultZapComment.slice(0, 280) : "";
  const liveFeedOpen = typeof obj.liveFeedOpen === "boolean" ? obj.liveFeedOpen : null;
  return {
    relays,
    disabledRelays,
    enableP2P: obj.enableP2P !== false,
    refreshProfiles: obj.refreshProfiles !== false,
    relayGraphUpdates: obj.relayGraphUpdates !== false,
    showMutes: obj.showMutes === true,
    showOvermuted: obj.showOvermuted === true,
    showAvatars: obj.showAvatars !== false,
    showClusterLabels: obj.showClusterLabels === true,
    graphMaxDistance,
    graphNodeLimit,
    graphMaxClusters,
    graphColorMode,
    graphIs3D: obj.graphIs3D === true,
    graph3DFlyMode: obj.graph3DFlyMode === true,
    primaryCurrency,
    defaultZapSats,
    defaultZapComment,
    liveEnabled: obj.liveEnabled !== false,
    liveFeedOpen,
  };
}

function cloneSettings(s: GraphAppSettings): GraphAppSettings {
  return {
    relays: [...s.relays],
    disabledRelays: [...s.disabledRelays],
    enableP2P: s.enableP2P,
    refreshProfiles: s.refreshProfiles,
    relayGraphUpdates: s.relayGraphUpdates,
    showMutes: s.showMutes,
    showOvermuted: s.showOvermuted,
    showAvatars: s.showAvatars,
    showClusterLabels: s.showClusterLabels,
    graphMaxDistance: s.graphMaxDistance,
    graphNodeLimit: s.graphNodeLimit,
    graphMaxClusters: s.graphMaxClusters,
    graphColorMode: s.graphColorMode,
    graphIs3D: s.graphIs3D,
    graph3DFlyMode: s.graph3DFlyMode,
    primaryCurrency: s.primaryCurrency,
    defaultZapSats: s.defaultZapSats,
    defaultZapComment: s.defaultZapComment,
    liveEnabled: s.liveEnabled,
    liveFeedOpen: s.liveFeedOpen,
  };
}

function loadSettings(): GraphAppSettings {
  try {
    if (typeof localStorage === "undefined") return cloneSettings(DEFAULT_APP_SETTINGS);
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw === null) return cloneSettings(DEFAULT_APP_SETTINGS);
    return normalizeAppSettings(JSON.parse(raw));
  } catch {
    return cloneSettings(DEFAULT_APP_SETTINGS);
  }
}

function persistSettings(s: GraphAppSettings): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(s));
    }
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

type SettingsListener = (settings: GraphAppSettings) => void;

class GraphSettingsStore {
  private state: GraphAppSettings = loadSettings();
  private listeners = new Set<SettingsListener>();

  getState(): GraphAppSettings {
    return this.state;
  }

  getActiveRelays(): string[] {
    const disabled = new Set(this.state.disabledRelays);
    return this.state.relays.filter((url) => !disabled.has(url));
  }

  subscribe(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private commit(next: GraphAppSettings): void {
    this.state = next;
    persistSettings(next);
    for (const fn of this.listeners) fn(next);
  }

  update(patch: Partial<GraphAppSettings>): void {
    this.commit(normalizeAppSettings({ ...this.state, ...patch }));
  }

  addRelay(rawUrl: string): string | null {
    const url = normalizeRelayUrl(rawUrl);
    if (!url) return null;
    if (this.state.relays.includes(url)) {
      if (this.state.disabledRelays.includes(url)) {
        this.update({
          disabledRelays: this.state.disabledRelays.filter((r) => r !== url),
        });
      }
      return url;
    }
    this.update({
      relays: [...this.state.relays, url],
      disabledRelays: this.state.disabledRelays.filter((r) => r !== url),
    });
    return url;
  }

  toggleRelay(url: string): void {
    const isDisabled = this.state.disabledRelays.includes(url);
    this.update({
      disabledRelays: isDisabled
        ? this.state.disabledRelays.filter((r) => r !== url)
        : [...this.state.disabledRelays, url],
    });
  }

  removeRelay(url: string): void {
    this.update({
      relays: this.state.relays.filter((r) => r !== url),
      disabledRelays: this.state.disabledRelays.filter((r) => r !== url),
    });
  }

  resetRelays(): void {
    this.update({
      relays: [...DEFAULT_GRAPH_RELAYS],
      disabledRelays: [],
    });
  }

  resetAll(): void {
    this.commit(cloneSettings(DEFAULT_APP_SETTINGS));
  }
}

export const settingsStore = new GraphSettingsStore();
