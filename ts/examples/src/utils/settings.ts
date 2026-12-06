import { useEffect, useState } from "react";

export const SETTINGS_STORAGE_KEY = "iris.graph.settings.v1";

export const DEFAULT_GRAPH_RELAYS = [
  "wss://relay.snort.social",
  "wss://relay.primal.net",
  "wss://relay.ditto.pub",
  "wss://relay.damus.io",
  "wss://temp.iris.to",
  "wss://nos.lol",
] as const;

export interface GraphAppSettings {
  relays: string[];
  disabledRelays: string[];
  enableP2P: boolean;
  refreshProfiles: boolean;
  relayGraphUpdates: boolean;
  showMutes: boolean;
}

export const DEFAULT_APP_SETTINGS: GraphAppSettings = {
  relays: [...DEFAULT_GRAPH_RELAYS],
  disabledRelays: [],
  enableP2P: true,
  refreshProfiles: true,
  relayGraphUpdates: true,
  showMutes: false,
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
  return {
    relays,
    disabledRelays,
    enableP2P: obj.enableP2P !== false,
    refreshProfiles: obj.refreshProfiles !== false,
    relayGraphUpdates: obj.relayGraphUpdates !== false,
    showMutes: obj.showMutes === true,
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

export function useAppSettings(): GraphAppSettings {
  const [settings, setSettings] = useState<GraphAppSettings>(() => settingsStore.getState());
  useEffect(() => {
    setSettings(settingsStore.getState());
    return settingsStore.subscribe(setSettings);
  }, []);
  return settings;
}
