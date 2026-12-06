import type { NostrEvent, NostrRuntime, RuntimeSubscription } from "nostr-pubsub";
import type { NostrListEvent, ProfileEntry } from "../worker/protocol";

export const LIVE_USER_RELAYS = [
  "wss://relay.damus.io",
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://temp.iris.to",
] as const;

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

export interface RequestProfilesOptions {
  relays?: readonly string[];
  timeoutMs?: number;
  websocketImplementation?: typeof WebSocket;
  force?: boolean;
}

const MAX_REMEMBERED_KEYS = 4_000;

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
let batchFlushTimer: ReturnType<typeof setTimeout> | null = null;
let sharedRuntime: NostrRuntime | null = null;
let activeSharedSubs = 0;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
let runtimeGeneration = 0;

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
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  pendingProfileCallbacks.clear();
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
  if (!sharedRuntime) {
    sharedRuntime = new RuntimeCtor({
      relays: [...LIVE_USER_RELAYS],
      historyTimeoutMs: DEFAULT_TIMEOUT_MS,
      onError: () => {},
    });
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
  options?: RequestProfilesOptions
): () => void {
  const authors = Array.from(entries.keys());
  if (authors.length === 0) return () => {};
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
    return () => {};
  }

  let closed = false;
  let sub: RuntimeSubscription | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseRuntime: (() => void) | null = null;

  const finish = () => {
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
      safetyTimer = setTimeout(finish, timeoutMs + 250);

      const nextSub = runtime.subscribe(
        [{ kinds: [0], authors, limit: authors.length * 2 }],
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
            bestTsByPk.set(pk, ev.created_at);
            for (const cb of cbs) cb(parsed);
          },
          onEose: () => finish(),
          onError: () => {},
        },
        { cache: "network-only", deadline: Date.now() + timeoutMs }
      );
      if (closed) {
        nextSub.close();
      } else {
        sub = nextSub;
      }
    } catch {
      finish();
    }
  })();

  return finish;
}

function flushPendingProfileBatch(): void {
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  while (pendingProfileCallbacks.size > 0) {
    const chunk = new Map<string, Set<(profile: ProfileEntry) => void>>();
    for (const [pk, cbs] of pendingProfileCallbacks) {
      chunk.set(pk, cbs);
      pendingProfileCallbacks.delete(pk);
      if (chunk.size >= MAX_BATCH_AUTHORS) break;
    }
    runProfileBatchLookup(chunk);
  }
}

/**
 * Queue one or more pubkeys whose kind 0 profile metadata is missing locally.
 * Coalesces bursts across components into single batched Nostr kind-0 REQs with
 * freestanding WASM signature verification, querying each pubkey at most once per session.
 */
export function requestMissingProfiles(
  pubKeys: readonly string[],
  onProfile: (profile: ProfileEntry) => void,
  options?: RequestProfilesOptions
): () => void {
  if (typeof WebSocket === "undefined" && !options?.websocketImplementation) {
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
      if (existing) existing.add(onProfile);
      continue;
    }
    rememberBounded(requestedProfileKeys, pk);
    let set = pendingProfileCallbacks.get(pk);
    if (!set) pendingProfileCallbacks.set(pk, (set = new Set()));
    set.add(onProfile);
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
  let cleanupRuntime: (() => void) | null = null;

  const finish = (completed: boolean) => {
    if (closed) return;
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
      let bestKind0Ts = -1;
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

            if (ev.kind === 0 && ev.created_at > bestKind0Ts) {
              const parsed = parseKind0Profile(pk, ev.content);
              if (!parsed) return;
              bestKind0Ts = ev.created_at;
              callbacks.onProfile?.(parsed);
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
