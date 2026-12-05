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

const fetchedUsers = new Set<string>();
let sharedRuntime: NostrRuntime | null = null;
let activeSharedSubs = 0;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
let runtimeGeneration = 0;

export async function closeLiveUserFetcher(): Promise<void> {
  runtimeGeneration++;
  activeSharedSubs = 0;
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
    fetchedUsers.add(pk);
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
      const { NostrRuntime: RuntimeCtor, warmupVerifier } = await import("nostr-pubsub");
      await warmupVerifier().catch(() => false);
      if (closed) return;

      const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const useScoped = Boolean(options?.relays || options?.websocketImplementation);
      let runtime: NostrRuntime;

      if (useScoped) {
        runtime = new RuntimeCtor({
          relays: [...(options?.relays ?? LIVE_USER_RELAYS)],
          historyTimeoutMs: timeoutMs,
          websocketImplementation: options?.websocketImplementation,
          onError: () => {},
        });
        cleanupRuntime = () => {
          void runtime.close().catch(() => {});
        };
      } else {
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
        runtime = sharedRuntime;
        const gen = runtimeGeneration;
        activeSharedSubs++;
        cleanupRuntime = () => {
          if (gen !== runtimeGeneration) return;
          activeSharedSubs = Math.max(0, activeSharedSubs - 1);
          if (activeSharedSubs === 0 && sharedRuntime) {
            idleCloseTimer = setTimeout(() => {
              idleCloseTimer = null;
              void closeLiveUserFetcher();
            }, IDLE_RUNTIME_CLOSE_MS);
          }
        };
      }

      if (closed) {
        cleanupRuntime?.();
        cleanupRuntime = null;
        return;
      }

      let bestKind0Ts = -1;
      let bestKind3Ts = -1;

      safetyTimer = setTimeout(() => finish(true), timeoutMs + 250);

      const nextSub = runtime.subscribe(
        [{ kinds: [0, 3], authors: [pk], limit: 4 }],
        {
          onEvent: (ev: NostrEvent) => {
            if (closed) return;
            if (ev.pubkey.toLowerCase() !== pk || typeof ev.created_at !== "number") return;
            receivedOrCompleted = true;

            if (
              ev.kind === 0 &&
              ev.created_at > bestKind0Ts &&
              typeof ev.content === "string" &&
              ev.content.length <= MAX_PROFILE_CONTENT_BYTES
            ) {
              bestKind0Ts = ev.created_at;
              try {
                const parsed = JSON.parse(ev.content) as unknown;
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
                const record = parsed as Record<string, unknown>;
                const name =
                  (typeof record.display_name === "string" && record.display_name.trim()) ||
                  (typeof record.name === "string" && record.name.trim()) ||
                  (typeof record.username === "string" && record.username.trim()) ||
                  "";
                callbacks.onProfile?.({
                  pubKey: pk,
                  name,
                  nip05: typeof record.nip05 === "string" ? record.nip05 : undefined,
                  picture: typeof record.picture === "string" ? record.picture : undefined,
                  about: typeof record.about === "string" ? record.about : undefined,
                  website: typeof record.website === "string" ? record.website : undefined,
                });
              } catch {
                // ignore malformed kind 0 JSON
              }
            } else if (ev.kind === 3 && ev.created_at > bestKind3Ts && Array.isArray(ev.tags)) {
              bestKind3Ts = ev.created_at;
              callbacks.onListEvent?.({
                kind: 3,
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
