import type { NostrEvent, NostrRuntime, RuntimeSubscription } from "nostr-pubsub";
import type { NostrListEvent, ProfileEntry } from "../worker/protocol";
import { DEFAULT_GRAPH_RELAYS, settingsStore } from "./settings";

export const LIVE_USER_RELAYS = DEFAULT_GRAPH_RELAYS;

const DEFAULT_TIMEOUT_MS = 4500;
const IDLE_RUNTIME_CLOSE_MS = 30_000;
const MAX_PROFILE_CONTENT_BYTES = 256_000;
const BATCH_DEBOUNCE_MS = 45;
const MAX_BATCH_AUTHORS = 40;
const HEX_64 = /^[0-9a-f]{64}$/i;

export interface FetchUserLiveCallbacks {
  onProfile?: (profile: ProfileEntry) => void;
  onListEvent?: (event: NostrListEvent) => void;
  onDone?: () => void;
}

export interface FetchUserLiveOptions {
  relays?: readonly string[];
  timeoutMs?: number;
  websocketImplementation?: typeof WebSocket;
  force?: boolean;
}

export interface ProfileBatchSettledResult {
  requested: string[];
  received: string[];
  completedSources: number;
}

export interface RequestProfilesOptions {
  relays?: readonly string[];
  timeoutMs?: number;
  websocketImplementation?: typeof WebSocket;
  force?: boolean;
  onSettled?: (result: ProfileBatchSettledResult) => void;
}

const MAX_REMEMBERED_KEYS = 12_000;

function rememberBounded(set: Set<string>, key: string): void {
  if (!set.has(key) && set.size >= MAX_REMEMBERED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

const fetchedUsers = new Set<string>();
const requestedProfileKeys = new Set<string>();
const pendingProfileCallbacks = new Map<string, Set<(profile: ProfileEntry) => void>>();
const pendingSettledCallbacks = new Map<string, Set<(result: ProfileBatchSettledResult) => void>>();
const bestKind0TsByPk = new Map<string, number>();

function rememberBestKind0Ts(pk: string, ts: number): boolean {
  const prev = bestKind0TsByPk.get(pk);
  if (prev !== undefined && ts < prev) return false;
  if (prev === undefined && bestKind0TsByPk.size >= MAX_REMEMBERED_KEYS) {
    const oldest = bestKind0TsByPk.keys().next().value;
    if (oldest !== undefined) bestKind0TsByPk.delete(oldest);
  }
  bestKind0TsByPk.set(pk, ts);
  return true;
}

export interface LightningProfileInfo {
  lud16?: string;
  lud06?: string;
}

const MAX_LIGHTNING_CACHE = 2_000;
const lightningInfoCache = new Map<string, { info: LightningProfileInfo; createdAt: number }>();

function rememberLightningInfo(
  pubKey: string,
  info: LightningProfileInfo,
  createdAt = 0
): void {
  const pk = pubKey.toLowerCase();
  const prev = lightningInfoCache.get(pk);
  if (prev && createdAt > 0 && prev.createdAt > createdAt) return;
  if (!prev && lightningInfoCache.size >= MAX_LIGHTNING_CACHE) {
    const oldest = lightningInfoCache.keys().next().value;
    if (oldest !== undefined) lightningInfoCache.delete(oldest);
  }
  lightningInfoCache.set(pk, {
    info: {
      lud16: info.lud16 || prev?.info.lud16,
      lud06: info.lud06 || prev?.info.lud06,
    },
    createdAt: Math.max(createdAt, prev?.createdAt ?? 0),
  });
}

export function getCachedLightningInfo(pubKey: string): LightningProfileInfo | null {
  const entry = lightningInfoCache.get(pubKey.toLowerCase());
  if (!entry) return null;
  if (!entry.info.lud16 && !entry.info.lud06) return null;
  return entry.info;
}

export function parseKind0Lightning(content: string): LightningProfileInfo | null {
  if (typeof content !== "string" || content.length === 0 || content.length > MAX_PROFILE_CONTENT_BYTES) {
    return null;
  }
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const lud16 =
      typeof record.lud16 === "string" && record.lud16.trim() ? record.lud16.trim() : undefined;
    const lud06 =
      typeof record.lud06 === "string" && record.lud06.trim() ? record.lud06.trim() : undefined;
    if (!lud16 && !lud06) return null;
    return { lud16, lud06 };
  } catch {
    return null;
  }
}
let batchFlushTimer: ReturnType<typeof setTimeout> | null = null;
let sharedRuntime: NostrRuntime | null = null;
let sharedRelaysKey = "";
let activeSharedSubs = 0;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
let runtimeGeneration = 0;

settingsStore.subscribe(() => {
  const nextKey = settingsStore.getActiveRelays().join(",");
  if (sharedRuntime && nextKey !== sharedRelaysKey) {
    sharedRelaysKey = nextKey;
    sharedRuntime.setRelays(settingsStore.getActiveRelays());
  }
});

export function parseKind0Profile(pubKey: string, content: string): ProfileEntry | null {
  if (typeof content !== "string" || content.length === 0 || content.length > MAX_PROFILE_CONTENT_BYTES) {
    return null;
  }
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const name =
      (typeof record.display_name === "string" && record.display_name.trim()) ||
      (typeof record.name === "string" && record.name.trim()) ||
      (typeof record.username === "string" && record.username.trim()) ||
      "";
    const nip05 = typeof record.nip05 === "string" && record.nip05.trim() ? record.nip05.trim() : undefined;
    const picture =
      typeof record.picture === "string" && record.picture.trim() ? record.picture.trim() : undefined;
    const about = typeof record.about === "string" ? record.about : undefined;
    const website =
      typeof record.website === "string" && record.website.trim() ? record.website.trim() : undefined;
    const lud16 =
      typeof record.lud16 === "string" && record.lud16.trim() ? record.lud16.trim() : undefined;
    const lud06 =
      typeof record.lud06 === "string" && record.lud06.trim() ? record.lud06.trim() : undefined;
    if (lud16 || lud06) {
      rememberLightningInfo(pubKey, { lud16, lud06 });
    }
    if (!name && !nip05 && !picture && !about && !website) return null;
    return {
      pubKey: pubKey.toLowerCase(),
      name,
      nip05,
      picture,
      about,
      website,
    };
  } catch {
    return null;
  }
}

export async function closeLiveUserFetcher(): Promise<void> {
  runtimeGeneration++;
  activeSharedSubs = 0;
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  pendingProfileCallbacks.clear();
  pendingSettledCallbacks.clear();
  if (idleCloseTimer !== null) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
  const rt = sharedRuntime;
  sharedRuntime = null;
  if (rt) {
    await rt.close().catch(() => {});
  }
}

export function clearFetchedLiveUsers(): void {
  fetchedUsers.clear();
  requestedProfileKeys.clear();
  lightningInfoCache.clear();
  bestKind0TsByPk.clear();
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  pendingProfileCallbacks.clear();
  pendingSettledCallbacks.clear();
}

/**
 * Resolve a user's Lightning address (`lud16` / `lud06`) from the session cache
 * or by querying their latest kind-0 metadata event over the shared relay pool.
 */
export function fetchUserLightningInfo(
  pubKey: string,
  options?: {
    relays?: readonly string[];
    timeoutMs?: number;
    websocketImplementation?: typeof WebSocket;
    force?: boolean;
  }
): { promise: Promise<LightningProfileInfo | null>; cancel: () => void } {
  const pk = pubKey.trim().toLowerCase();
  if (!HEX_64.test(pk)) {
    return { promise: Promise.resolve(null), cancel: () => {} };
  }
  if (!options?.force) {
    const cached = getCachedLightningInfo(pk);
    if (cached) {
      return { promise: Promise.resolve(cached), cancel: () => {} };
    }
  }
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
    return { promise: Promise.resolve(null), cancel: () => {} };
  }

  let settled = false;
  let sub: RuntimeSubscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let releaseRuntime: (() => void) | null = null;
  let bestTs = -1;
  let bestInfo: LightningProfileInfo | null = null;
  let resolvePromise: (info: LightningProfileInfo | null) => void = () => {};

  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();
    resolvePromise(bestInfo ?? getCachedLightningInfo(pk));
  };

  const promise = new Promise<LightningProfileInfo | null>((resolve) => {
    resolvePromise = resolve;
    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 3_500;
        const { runtime, release } = await acquireLiveRuntime({
          relays: options?.relays,
          timeoutMs,
          websocketImplementation: options?.websocketImplementation,
        });
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 200);

        const nextSub = runtime.subscribe(
          [{ kinds: [0], authors: [pk], limit: 4 }],
          {
            onEvent: (ev: NostrEvent) => {
              if (settled || ev.kind !== 0 || ev.pubkey.toLowerCase() !== pk) return;
              const ts = typeof ev.created_at === "number" ? ev.created_at : 0;
              if (ts < bestTs) return;
              const parsed = parseKind0Lightning(ev.content);
              if (parsed) {
                bestTs = ts;
                bestInfo = parsed;
                rememberLightningInfo(pk, parsed, ts);
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });

  return { promise, cancel: finish };
}

async function acquireLiveRuntime(options?: {
  relays?: readonly string[];
  timeoutMs?: number;
  websocketImplementation?: typeof WebSocket;
}): Promise<{ runtime: NostrRuntime; release: () => void }> {
  const { NostrRuntime: RuntimeCtor, warmupVerifier } = await import("nostr-pubsub");
  await warmupVerifier().catch(() => false);

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const useScoped = Boolean(options?.relays || options?.websocketImplementation);
  if (useScoped) {
    const runtime = new RuntimeCtor({
      relays: [...(options?.relays ?? LIVE_USER_RELAYS)],
      historyTimeoutMs: timeoutMs,
      websocketImplementation: options?.websocketImplementation,
      onError: () => {},
    });
    return {
      runtime,
      release: () => {
        void runtime.close().catch(() => {});
      },
    };
  }

  if (idleCloseTimer !== null) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
  const activeRelays = settingsStore.getActiveRelays();
  const nextRelaysKey = activeRelays.join(",");
  if (!sharedRuntime) {
    sharedRelaysKey = nextRelaysKey;
    sharedRuntime = new RuntimeCtor({
      relays: activeRelays,
      historyTimeoutMs: DEFAULT_TIMEOUT_MS,
      onError: () => {},
    });
  } else if (sharedRelaysKey !== nextRelaysKey) {
    sharedRelaysKey = nextRelaysKey;
    sharedRuntime.setRelays(activeRelays);
  }
  const runtime = sharedRuntime;
  const gen = runtimeGeneration;
  activeSharedSubs++;
  return {
    runtime,
    release: () => {
      if (gen !== runtimeGeneration) return;
      activeSharedSubs = Math.max(0, activeSharedSubs - 1);
      if (activeSharedSubs === 0 && sharedRuntime) {
        idleCloseTimer = setTimeout(() => {
          idleCloseTimer = null;
          void closeLiveUserFetcher();
        }, IDLE_RUNTIME_CLOSE_MS);
      }
    },
  };
}

function runProfileBatchLookup(
  entries: Map<string, Set<(profile: ProfileEntry) => void>>,
  options?: RequestProfilesOptions,
  settledCallbacks?: Set<(result: ProfileBatchSettledResult) => void>
): () => void {
  const authors = Array.from(entries.keys());
  if (authors.length === 0) return () => {};
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
    return () => {};
  }
  if (!options?.force && !settingsStore.getState().refreshProfiles) {
    return () => {};
  }

  let closed = false;
  let sub: RuntimeSubscription | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseRuntime: (() => void) | null = null;
  const receivedPks = new Set<string>();

  const finish = (completedSources = 0, cancelled = false) => {
    if (closed) return;
    closed = true;
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();

    // If no relay cleanly completed EOSE (e.g. offline, connecting, or rate-limited),
    // release unreceived pubkeys so a subsequent zoom/hover/click can retry them.
    if (!options?.force && completedSources === 0) {
      for (let i = 0; i < authors.length; i++) {
        const pk = authors[i];
        if (!receivedPks.has(pk)) {
          requestedProfileKeys.delete(pk);
        }
      }
    }

    if (!cancelled) {
      const result: ProfileBatchSettledResult = {
        requested: authors,
        received: Array.from(receivedPks),
        completedSources,
      };
      options?.onSettled?.(result);
      if (settledCallbacks) {
        for (const cb of settledCallbacks) cb(result);
      }
    }
  };

  void (async () => {
    try {
      const { runtime, release } = await acquireLiveRuntime(options);
      if (closed) {
        release();
        return;
      }
      releaseRuntime = release;

      const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const bestTsByPk = new Map<string, number>();
      safetyTimer = setTimeout(() => finish(0, false), timeoutMs + 250);

      const activeRelayCount = options?.relays?.length ?? settingsStore.getActiveRelays().length;
      const settle =
        !options?.relays && activeRelayCount >= 2
          ? { sources: Math.min(3, activeRelayCount), graceMs: 650 }
          : undefined;

      const nextSub = runtime.subscribe(
        [{ kinds: [0], authors, limit: Math.max(authors.length * 2, 16) }],
        {
          onEvent: (ev: NostrEvent) => {
            if (closed || ev.kind !== 0 || typeof ev.created_at !== "number") return;
            const pk = ev.pubkey.toLowerCase();
            const cbs = entries.get(pk);
            if (!cbs) return;
            const prevTs = bestTsByPk.get(pk) ?? -1;
            if (ev.created_at <= prevTs) return;
            const parsed = parseKind0Profile(pk, ev.content);
            if (!parsed) return;
            if (!rememberBestKind0Ts(pk, ev.created_at)) return;
            bestTsByPk.set(pk, ev.created_at);
            receivedPks.add(pk);
            for (const cb of cbs) cb(parsed);
          },
          onEose: (completion) => {
            const completedSources =
              completion?.sources?.reduce((count, src) => count + (src.complete ? 1 : 0), 0) ??
              (completion?.complete ? 1 : 0);
            finish(completedSources, false);
          },
          onError: () => {},
        },
        {
          cache: "network-only",
          deadline: Date.now() + timeoutMs,
          ...(settle ? { settle } : {}),
        }
      );
      if (closed) {
        nextSub.close();
      } else {
        sub = nextSub;
      }
    } catch {
      finish(0, false);
    }
  })();

  return () => finish(0, true);
}

function flushPendingProfileBatch(): void {
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  while (pendingProfileCallbacks.size > 0) {
    const chunk = new Map<string, Set<(profile: ProfileEntry) => void>>();
    const chunkSettled = new Set<(result: ProfileBatchSettledResult) => void>();
    for (const [pk, cbs] of pendingProfileCallbacks) {
      chunk.set(pk, cbs);
      pendingProfileCallbacks.delete(pk);
      const settled = pendingSettledCallbacks.get(pk);
      if (settled) {
        for (const cb of settled) chunkSettled.add(cb);
        pendingSettledCallbacks.delete(pk);
      }
      if (chunk.size >= MAX_BATCH_AUTHORS) break;
    }
    runProfileBatchLookup(chunk, undefined, chunkSettled.size > 0 ? chunkSettled : undefined);
  }
}

/**
 * Queue one or more pubkeys whose kind 0 profile metadata is missing locally.
 * Coalesces bursts across components into single batched Nostr kind-0 REQs with
 * freestanding WASM signature verification, querying each pubkey at most once per session
 * unless all relays failed to complete.
 */
export function requestMissingProfiles(
  pubKeys: readonly string[],
  onProfile: (profile: ProfileEntry) => void,
  options?: RequestProfilesOptions
): () => void {
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
    return () => {};
  }
  if (!options?.force && !settingsStore.getState().refreshProfiles) {
    return () => {};
  }

  const useScoped = Boolean(options?.relays || options?.websocketImplementation || options?.force);
  if (useScoped) {
    const entries = new Map<string, Set<(profile: ProfileEntry) => void>>();
    for (const raw of pubKeys) {
      const pk = raw?.trim().toLowerCase();
      if (!pk || !HEX_64.test(pk)) continue;
      if (!options?.force && requestedProfileKeys.has(pk)) continue;
      if (!options?.force) rememberBounded(requestedProfileKeys, pk);
      let set = entries.get(pk);
      if (!set) entries.set(pk, (set = new Set()));
      set.add(onProfile);
    }
    return runProfileBatchLookup(entries, options);
  }

  let addedAny = false;
  for (const raw of pubKeys) {
    const pk = raw?.trim().toLowerCase();
    if (!pk || !HEX_64.test(pk)) continue;
    if (requestedProfileKeys.has(pk)) {
      const existing = pendingProfileCallbacks.get(pk);
      if (existing) {
        existing.add(onProfile);
        if (options?.onSettled) {
          let s = pendingSettledCallbacks.get(pk);
          if (!s) pendingSettledCallbacks.set(pk, (s = new Set()));
          s.add(options.onSettled);
        }
      }
      continue;
    }
    rememberBounded(requestedProfileKeys, pk);
    let set = pendingProfileCallbacks.get(pk);
    if (!set) pendingProfileCallbacks.set(pk, (set = new Set()));
    set.add(onProfile);
    if (options?.onSettled) {
      let s = pendingSettledCallbacks.get(pk);
      if (!s) pendingSettledCallbacks.set(pk, (s = new Set()));
      s.add(options.onSettled);
    }
    addedAny = true;
  }

  if (addedAny) {
    if (pendingProfileCallbacks.size >= MAX_BATCH_AUTHORS) {
      flushPendingProfileBatch();
    } else if (batchFlushTimer === null) {
      batchFlushTimer = setTimeout(flushPendingProfileBatch, BATCH_DEBOUNCE_MS);
    }
  }
  return () => {};
}

/**
 * Lazy nostr-pubsub fetcher for a single user's latest kind 0 (profile) and
 * kind 3 (follow list) events. Warms up and uses nostr-pubsub's freestanding
 * secp256k1 WASM verifier so every admitted profile and follow list is
 * cryptographically verified while reusing relay connections across views.
 */
export function fetchUserLiveFromRelays(
  pubKey: string,
  callbacks: FetchUserLiveCallbacks,
  options?: FetchUserLiveOptions
): () => void {
  const pk = pubKey.toLowerCase();
  if (
    (!options?.force && fetchedUsers.has(pk)) ||
    (typeof WebSocket === "undefined" && !options?.websocketImplementation)
  ) {
    callbacks.onDone?.();
    return () => {};
  }
  if (!options?.force) {
    rememberBounded(fetchedUsers, pk);
  }

  let closed = false;
  let receivedOrCompleted = false;
  let sub: RuntimeSubscription | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let profileCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingProfile: { ts: number; entry: ProfileEntry } | null = null;
  let lastEmittedKind0Ts = -1;
  let cleanupRuntime: (() => void) | null = null;

  const flushPendingProfile = () => {
    if (profileCoalesceTimer !== null) {
      clearTimeout(profileCoalesceTimer);
      profileCoalesceTimer = null;
    }
    if (!pendingProfile) return;
    const { ts, entry } = pendingProfile;
    pendingProfile = null;
    if (ts <= lastEmittedKind0Ts) return;
    if (!rememberBestKind0Ts(pk, ts)) return;
    lastEmittedKind0Ts = ts;
    callbacks.onProfile?.(entry);
  };

  const finish = (completed: boolean) => {
    if (closed) return;
    if (completed) {
      flushPendingProfile();
    } else if (profileCoalesceTimer !== null) {
      clearTimeout(profileCoalesceTimer);
      profileCoalesceTimer = null;
      pendingProfile = null;
    }
    closed = true;
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (!completed && !receivedOrCompleted && !options?.force) {
      fetchedUsers.delete(pk);
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = cleanupRuntime;
    cleanupRuntime = null;
    release?.();
    callbacks.onDone?.();
  };

  void (async () => {
    try {
      const { runtime, release } = await acquireLiveRuntime(options);
      if (closed) {
        release();
        return;
      }
      cleanupRuntime = release;

      const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let bestKind0Ts = bestKind0TsByPk.get(pk) ?? -1;
      let bestKind3Ts = -1;
      let bestKind10000Ts = -1;

      safetyTimer = setTimeout(() => finish(true), timeoutMs + 250);

      const nextSub = runtime.subscribe(
        [{ kinds: [0, 3, 10000], authors: [pk], limit: 6 }],
        {
          onEvent: (ev: NostrEvent) => {
            if (closed) return;
            if (ev.pubkey.toLowerCase() !== pk || typeof ev.created_at !== "number") return;
            receivedOrCompleted = true;

            if (ev.kind === 0 && ev.created_at >= bestKind0Ts && ev.created_at > lastEmittedKind0Ts) {
              const parsed = parseKind0Profile(pk, ev.content);
              if (!parsed) return;
              bestKind0Ts = ev.created_at;
              pendingProfile = { ts: ev.created_at, entry: parsed };
              if (profileCoalesceTimer === null) {
                // Coalesce multi-relay kind 0 bursts briefly so an older relay event doesn't
                // flash stale name/avatar/bio 50ms before a newer relay event arrives.
                profileCoalesceTimer = setTimeout(() => {
                  if (!closed) flushPendingProfile();
                }, 120);
              }
            } else if (ev.kind === 3 && ev.created_at > bestKind3Ts && Array.isArray(ev.tags)) {
              bestKind3Ts = ev.created_at;
              callbacks.onListEvent?.({
                kind: 3,
                pubkey: pk,
                created_at: ev.created_at,
                tags: ev.tags.map((t) => [...t]),
              });
            } else if (
              ev.kind === 10000 &&
              ev.created_at > bestKind10000Ts &&
              Array.isArray(ev.tags)
            ) {
              bestKind10000Ts = ev.created_at;
              callbacks.onListEvent?.({
                kind: 10000,
                pubkey: pk,
                created_at: ev.created_at,
                tags: ev.tags.map((t) => [...t]),
              });
            }
          },
          onEose: () => {
            receivedOrCompleted = true;
            finish(true);
          },
          onError: () => {
            // Non-fatal relay disconnects are expected on public Nostr relays
          },
        },
        { cache: "network-only", deadline: Date.now() + timeoutMs }
      );
      if (closed) {
        nextSub.close();
      } else {
        sub = nextSub;
      }
    } catch {
      finish(false);
    }
  })();

  return () => {
    finish(false);
  };
}

/**
 * Fetch the newest cryptographically verified kind 3 contact list event for `pubKey`
 * (including full tags & content) so Follow / Unfollow preserves relay hints, petnames,
 * and non-`p` tags without risking data loss.
 */
export function fetchLatestContactsEvent(
  pubKey: string,
  options?: { relays?: readonly string[]; timeoutMs?: number; websocketImplementation?: typeof WebSocket }
): Promise<NostrEvent | null> {
  const pk = pubKey.trim().toLowerCase();
  if (!HEX_64.test(pk)) return Promise.resolve(null);
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
    return Promise.resolve(null);
  }

  return new Promise<NostrEvent | null>((resolve) => {
    let settled = false;
    let best: NostrEvent | null = null;
    let sub: RuntimeSubscription | null = null;
    let releaseRuntime: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const activeSub = sub;
      sub = null;
      activeSub?.close();
      const release = releaseRuntime;
      releaseRuntime = null;
      release?.();
      resolve(best);
    };

    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 5_000;
        const { runtime, release } = await acquireLiveRuntime(options);
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 250);

        const nextSub = runtime.subscribe(
          [{ kinds: [3], authors: [pk], limit: 4 }],
          {
            onEvent: (ev: NostrEvent) => {
              if (settled || ev.kind !== 3 || ev.pubkey.toLowerCase() !== pk) return;
              if (!best || ev.created_at > best.created_at) {
                best = {
                  ...ev,
                  tags: Array.isArray(ev.tags) ? ev.tags.map((t) => [...t]) : [],
                };
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });
}

export interface PublishSignedEventResult {
  accepted: boolean;
  acceptedRelays: string[];
  failedRelays: string[];
}

/**
 * Publish a signed Nostr event (e.g. kind 3 follow list or kind 0 profile) to active relays
 * via `NostrRuntime`.
 */
export async function publishSignedEvent(
  event: NostrEvent,
  options?: { relays?: readonly string[]; timeoutMs?: number; websocketImplementation?: typeof WebSocket }
): Promise<PublishSignedEventResult> {
  const relays = [...(options?.relays ?? settingsStore.getActiveRelays())];
  if (relays.length === 0) {
    throw new Error("No relays are enabled in Settings. Enable at least one relay to publish.");
  }
  const { runtime, release } = await acquireLiveRuntime({
    relays,
    timeoutMs: options?.timeoutMs ?? 6_000,
    websocketImplementation: options?.websocketImplementation,
  });
  try {
    const res = await runtime.publish(event, { relays, requireAck: true });
    const acceptedRelays: string[] = [];
    const failedRelays: string[] = [];
    for (const src of res.sources) {
      if (src.accepted) acceptedRelays.push(src.id);
      else failedRelays.push(src.id);
    }
    return {
      accepted: res.accepted || acceptedRelays.length > 0,
      acceptedRelays,
      failedRelays,
    };
  } finally {
    release();
  }
}

type LocalPostedNoteListener = (event: NostrEvent) => void;
const localPostedNoteListeners = new Set<LocalPostedNoteListener>();

export function emitLocalPostedNote(event: NostrEvent): void {
  for (const fn of localPostedNoteListeners) {
    fn(event);
  }
}

export function subscribeLocalPostedNotes(fn: LocalPostedNoteListener): () => void {
  localPostedNoteListeners.add(fn);
  return () => localPostedNoteListeners.delete(fn);
}

export interface LocalListActionEvent {
  kind: 3 | 10000;
  srcPubKey: string;
  targetPubKey: string;
  action: "followed" | "unfollowed" | "muted" | "unmuted";
}

type LocalListActionListener = (event: LocalListActionEvent) => void;
const localListActionListeners = new Set<LocalListActionListener>();

export function emitLocalListAction(event: LocalListActionEvent): void {
  for (const fn of localListActionListeners) {
    fn(event);
  }
}

export function subscribeLocalListActions(fn: LocalListActionListener): () => void {
  localListActionListeners.add(fn);
  return () => localListActionListeners.delete(fn);
}

export interface FetchUserPostsPageOptions {
  kinds?: readonly number[];
  until?: number;
  limit?: number;
  relays?: readonly string[];
  timeoutMs?: number;
  websocketImplementation?: typeof WebSocket;
  onUpdate?: (posts: NostrEvent[]) => void;
}

/**
 * Fetch a page of events by `pubKey` for the given Nostr `kinds` (defaults to `[1]`)
 * from active relays (non-blocking, streams incremental updates via `onUpdate` and resolves
 * on EOSE/timeout).
 */
export function fetchUserPostsPage(
  pubKey: string,
  options?: FetchUserPostsPageOptions
): { promise: Promise<NostrEvent[]>; cancel: () => void } {
  const pk = pubKey.trim().toLowerCase();
  if (!HEX_64.test(pk) || (typeof WebSocket === "undefined" && !options?.websocketImplementation)) {
    return { promise: Promise.resolve([]), cancel: () => {} };
  }

  const kinds =
    options?.kinds && options.kinds.length > 0 ? Array.from(new Set(options.kinds)) : [1];
  const allowedKinds = new Set(kinds);

  let settled = false;
  let sub: RuntimeSubscription | null = null;
  let releaseRuntime: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  const byId = new Map<string, NostrEvent>();

  const sortedPosts = () =>
    Array.from(byId.values()).sort((a, b) =>
      b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
    );

  let resolvePromise: (posts: NostrEvent[]) => void = () => {};

  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();
    resolvePromise(sortedPosts());
  };

  const promise = new Promise<NostrEvent[]>((resolve) => {
    resolvePromise = resolve;

    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 3_500;
        const limit = Math.max(1, Math.min(80, options?.limit ?? 12));
        const { runtime, release } = await acquireLiveRuntime({
          relays: options?.relays,
          timeoutMs,
          websocketImplementation: options?.websocketImplementation,
        });
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 200);

        const filter: { kinds: number[]; authors: string[]; limit: number; until?: number } = {
          kinds,
          authors: [pk],
          limit,
        };
        if (typeof options?.until === "number" && Number.isFinite(options.until)) {
          filter.until = Math.floor(options.until);
        }

        const nextSub = runtime.subscribe(
          [filter],
          {
            onEvent: (ev: NostrEvent) => {
              if (settled || !allowedKinds.has(ev.kind) || ev.pubkey.toLowerCase() !== pk) return;
              if (typeof filter.until === "number" && ev.created_at > filter.until) return;
              const eid = ev.id.toLowerCase();
              if (byId.has(eid)) return;
              byId.set(eid, {
                ...ev,
                id: eid,
                pubkey: pk,
                tags: Array.isArray(ev.tags) ? ev.tags.map((t) => [...t]) : [],
              });
              if (options?.onUpdate && emitTimer === null) {
                emitTimer = setTimeout(() => {
                  emitTimer = null;
                  if (!settled) options.onUpdate?.(sortedPosts());
                }, 60);
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });

  return { promise, cancel: finish };
}

const MAX_BATCH_EVENT_IDS = 60;

/**
 * Non-blocking batch lookup of verified Nostr events by hex event IDs.
 * Streams incremental updates via `onUpdate` and finishes early as soon as all
 * requested IDs have arrived (or on EOSE/timeout).
 */
export function fetchEventsByIds(
  eventIds: readonly string[],
  options?: {
    relays?: readonly string[];
    timeoutMs?: number;
    websocketImplementation?: typeof WebSocket;
    onUpdate?: (events: Map<string, NostrEvent>) => void;
  }
): { promise: Promise<Map<string, NostrEvent>>; cancel: () => void } {
  const uniqueIds: string[] = [];
  const wanted = new Set<string>();
  for (const raw of eventIds) {
    const id = raw?.trim().toLowerCase();
    if (!id || !HEX_64.test(id) || wanted.has(id)) continue;
    wanted.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= MAX_BATCH_EVENT_IDS) break;
  }
  if (
    uniqueIds.length === 0 ||
    (typeof WebSocket === "undefined" && !options?.websocketImplementation)
  ) {
    return { promise: Promise.resolve(new Map()), cancel: () => {} };
  }

  let settled = false;
  let sub: RuntimeSubscription | null = null;
  let releaseRuntime: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  const byId = new Map<string, NostrEvent>();
  let resolvePromise: (events: Map<string, NostrEvent>) => void = () => {};

  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();
    resolvePromise(new Map(byId));
  };

  const promise = new Promise<Map<string, NostrEvent>>((resolve) => {
    resolvePromise = resolve;
    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 3_500;
        const { runtime, release } = await acquireLiveRuntime({
          relays: options?.relays,
          timeoutMs,
          websocketImplementation: options?.websocketImplementation,
        });
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 200);

        const nextSub = runtime.subscribe(
          [{ ids: uniqueIds, limit: uniqueIds.length }],
          {
            onEvent: (ev: NostrEvent) => {
              if (settled) return;
              const eid = ev.id?.toLowerCase();
              if (!eid || !wanted.has(eid) || byId.has(eid)) return;
              byId.set(eid, {
                ...ev,
                id: eid,
                pubkey: ev.pubkey.toLowerCase(),
                tags: Array.isArray(ev.tags) ? ev.tags.map((t) => [...t]) : [],
              });
              if (byId.size >= uniqueIds.length) {
                options?.onUpdate?.(new Map(byId));
                finish();
                return;
              }
              if (options?.onUpdate && emitTimer === null) {
                emitTimer = setTimeout(() => {
                  emitTimer = null;
                  if (!settled) options.onUpdate?.(new Map(byId));
                }, 60);
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });

  return { promise, cancel: finish };
}

/**
 * Non-blocking single-event lookup by hex event ID from active relays.
 * Resolves immediately on the first matching verified event (or null on EOSE/timeout).
 */
export function fetchEventById(
  eventId: string,
  options?: {
    relays?: readonly string[];
    timeoutMs?: number;
    websocketImplementation?: typeof WebSocket;
  }
): { promise: Promise<NostrEvent | null>; cancel: () => void } {
  const id = eventId.trim().toLowerCase();
  const req = fetchEventsByIds([id], options);
  return {
    promise: req.promise.then((map) => map.get(id) ?? null),
    cancel: req.cancel,
  };
}

const ENGAGEMENT_KINDS = [1, 6, 7, 16, 1111, 9735];
const MAX_ENGAGEMENT_BATCH_IDS = 20;

/**
 * Non-blocking batched fetch of engagement events (replies, reposts, reactions, zaps)
 * referencing up to 20 note IDs via `#e`. Streams incremental updates via `onUpdate`
 * and resolves on EOSE/timeout.
 */
export function fetchNoteEngagementEvents(
  eventIds: readonly string[],
  options?: {
    kinds?: readonly number[];
    limit?: number;
    relays?: readonly string[];
    timeoutMs?: number;
    websocketImplementation?: typeof WebSocket;
    onUpdate?: (events: NostrEvent[]) => void;
  }
): { promise: Promise<NostrEvent[]>; cancel: () => void } {
  const uniqueIds: string[] = [];
  const wanted = new Set<string>();
  for (const raw of eventIds) {
    const id = raw?.trim().toLowerCase();
    if (!id || !HEX_64.test(id) || wanted.has(id)) continue;
    wanted.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= MAX_ENGAGEMENT_BATCH_IDS) break;
  }
  if (
    uniqueIds.length === 0 ||
    (typeof WebSocket === "undefined" && !options?.websocketImplementation)
  ) {
    return { promise: Promise.resolve([]), cancel: () => {} };
  }

  const kinds =
    options?.kinds && options.kinds.length > 0 ? Array.from(new Set(options.kinds)) : ENGAGEMENT_KINDS;
  const allowedKinds = new Set(kinds);

  let settled = false;
  let sub: RuntimeSubscription | null = null;
  let releaseRuntime: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  const byId = new Map<string, NostrEvent>();
  let resolvePromise: (events: NostrEvent[]) => void = () => {};

  const snapshot = () => Array.from(byId.values());

  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();
    resolvePromise(snapshot());
  };

  const promise = new Promise<NostrEvent[]>((resolve) => {
    resolvePromise = resolve;
    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 3_500;
        const limit = Math.max(
          20,
          Math.min(500, options?.limit ?? uniqueIds.length * 50)
        );
        const { runtime, release } = await acquireLiveRuntime({
          relays: options?.relays,
          timeoutMs,
          websocketImplementation: options?.websocketImplementation,
        });
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 200);

        const nextSub = runtime.subscribe(
          [{ kinds, "#e": uniqueIds, limit }],
          {
            onEvent: (ev: NostrEvent) => {
              if (settled || !allowedKinds.has(ev.kind)) return;
              const eid = ev.id?.toLowerCase();
              if (!eid || byId.has(eid)) return;
              byId.set(eid, {
                ...ev,
                id: eid,
                pubkey: ev.pubkey.toLowerCase(),
                tags: Array.isArray(ev.tags) ? ev.tags.map((t) => [...t]) : [],
              });
              if (options?.onUpdate && emitTimer === null) {
                emitTimer = setTimeout(() => {
                  emitTimer = null;
                  if (!settled) options.onUpdate?.(snapshot());
                }, 80);
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });

  return { promise, cancel: finish };
}

const INTERACTION_KINDS = [1, 6, 7, 16, 20, 1111, 30023];

/**
 * Fetch a page of bidirectional interactions between `profilePubKey` and `viewerPubKey`
 * (profile tagging viewer OR viewer tagging profile) in a single two-filter relay subscription.
 */
export function fetchProfileInteractionsPage(
  profilePubKey: string,
  viewerPubKey: string,
  options?: {
    until?: number;
    limit?: number;
    relays?: readonly string[];
    timeoutMs?: number;
    websocketImplementation?: typeof WebSocket;
    onUpdate?: (events: NostrEvent[]) => void;
  }
): { promise: Promise<NostrEvent[]>; cancel: () => void } {
  const profilePk = profilePubKey.trim().toLowerCase();
  const viewerPk = viewerPubKey.trim().toLowerCase();
  if (
    !HEX_64.test(profilePk) ||
    !HEX_64.test(viewerPk) ||
    profilePk === viewerPk ||
    (typeof WebSocket === "undefined" && !options?.websocketImplementation)
  ) {
    return { promise: Promise.resolve([]), cancel: () => {} };
  }

  const allowedKinds = new Set(INTERACTION_KINDS);
  let settled = false;
  let sub: RuntimeSubscription | null = null;
  let releaseRuntime: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  const byId = new Map<string, NostrEvent>();
  let resolvePromise: (events: NostrEvent[]) => void = () => {};

  const sortedEvents = () =>
    Array.from(byId.values()).sort((a, b) =>
      b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
    );

  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    const activeSub = sub;
    sub = null;
    activeSub?.close();
    const release = releaseRuntime;
    releaseRuntime = null;
    release?.();
    resolvePromise(sortedEvents());
  };

  const promise = new Promise<NostrEvent[]>((resolve) => {
    resolvePromise = resolve;
    void (async () => {
      try {
        const timeoutMs = options?.timeoutMs ?? 3_500;
        const limit = Math.max(1, Math.min(60, options?.limit ?? 20));
        const { runtime, release } = await acquireLiveRuntime({
          relays: options?.relays,
          timeoutMs,
          websocketImplementation: options?.websocketImplementation,
        });
        if (settled) {
          release();
          return;
        }
        releaseRuntime = release;
        timer = setTimeout(finish, timeoutMs + 200);

        const until =
          typeof options?.until === "number" && Number.isFinite(options.until)
            ? Math.floor(options.until)
            : undefined;
        const filters = [
          {
            kinds: INTERACTION_KINDS,
            authors: [profilePk],
            "#p": [viewerPk],
            limit,
            ...(until !== undefined ? { until } : {}),
          },
          {
            kinds: INTERACTION_KINDS,
            authors: [viewerPk],
            "#p": [profilePk],
            limit,
            ...(until !== undefined ? { until } : {}),
          },
        ];

        const nextSub = runtime.subscribe(
          filters,
          {
            onEvent: (ev: NostrEvent) => {
              if (settled || !allowedKinds.has(ev.kind)) return;
              if (until !== undefined && ev.created_at > until) return;
              const author = ev.pubkey?.toLowerCase();
              const expectedTagged =
                author === profilePk ? viewerPk : author === viewerPk ? profilePk : null;
              if (!expectedTagged || !Array.isArray(ev.tags)) return;
              const matchesTag = ev.tags.some(
                (t) => t[0] === "p" && typeof t[1] === "string" && t[1].toLowerCase() === expectedTagged
              );
              if (!matchesTag) return;
              const eid = ev.id?.toLowerCase();
              if (!eid || byId.has(eid)) return;
              byId.set(eid, {
                ...ev,
                id: eid,
                pubkey: author,
                tags: ev.tags.map((t) => [...t]),
              });
              if (options?.onUpdate && emitTimer === null) {
                emitTimer = setTimeout(() => {
                  emitTimer = null;
                  if (!settled) options.onUpdate?.(sortedEvents());
                }, 60);
              }
            },
            onEose: () => finish(),
            onError: () => {},
          },
          { cache: "network-only", deadline: Date.now() + timeoutMs }
        );
        if (settled) {
          nextSub.close();
        } else {
          sub = nextSub;
        }
      } catch {
        finish();
      }
    })();
  });

  return { promise, cancel: finish };
}
