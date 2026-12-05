import { MemoryStore } from "@hashtree/core";
import {
  FipsNostrPubsubClient,
  FipsNostrPubsubEventSource,
  NostrRuntime,
  openPublicPeerFeedSource,
  type NostrEvent,
  type NostrFilter,
  type RuntimeSource,
  type RuntimeSubscription,
} from "nostr-pubsub";
import { verifyEvent as verifyNostrEventFast, warmupVerifier } from "nostr-pubsub/verify";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

export type LiveStreamMode = "live" | "all" | "p2p" | "off";
export type LiveEventCategory = "note" | "zap" | "reaction" | "repost" | "other";

export interface LiveActivityStats {
  mode: LiveStreamMode;
  connectedRelays: number;
  totalRelays: number;
  peerCount: number;
  totalMatched: number;
  p2pMatched: number;
}

export interface LiveActivityCallbacks {
  onTwinkle: (nodeIndex: number, category: LiveEventCategory, fromP2P: boolean) => void;
  onMention: (
    srcIndex: number,
    dstIndex: number,
    category: LiveEventCategory,
    fromP2P: boolean
  ) => void;
  onStats?: (stats: LiveActivityStats) => void;
}

// High-signal public relays + Iris discovery relay for nostr-pubsub.
export const LIVE_NOSTR_RELAYS = [
  "wss://relay.snort.social",
  "wss://relay.primal.net",
  "wss://relay.ditto.pub",
  "wss://relay.damus.io",
  "wss://temp.iris.to",
] as const;

const P2P_DISCOVERY_RELAYS = [
  "wss://temp.iris.to",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://nos.lol",
];

const P2P_DISCOVERY_APP = "iris-social-v1";
const SOCIAL_LIVE_KINDS = [1, 6, 7, 16, 20, 1111, 9735, 30023];
const P2P_ALLOWED_KINDS = [0, 1, 3, 6, 7, 16, 20, 1111, 9735, 30023, 37195];
const MAX_SEEN_IDS = 2_048;
const MAX_TARGETS_PER_EVENT = 3;
const MAX_QUEUE_DEPTH = 48;
const HEX_64 = /^[0-9a-f]{64}$/i;

export const LIVE_CATEGORY_RGB: Record<LiveEventCategory, [number, number, number]> = {
  note: [0.30, 0.94, 1.0], // Electric cyan
  zap: [1.0, 0.87, 0.24], // Radiant gold
  reaction: [1.0, 0.44, 0.64], // Neon rose
  repost: [0.22, 0.95, 0.65], // Luminous emerald
  other: [0.78, 0.68, 1.0], // Starlight violet
};

export function classifyEventCategory(kind: number): LiveEventCategory {
  if (kind === 9735) return "zap";
  if (kind === 7) return "reaction";
  if (kind === 6 || kind === 16) return "repost";
  if (kind === 1 || kind === 1111 || kind === 20 || kind === 30023) return "note";
  return "other";
}

/**
 * Extract normalized sender and distinct mentioned #p pubkeys from a Nostr event.
 * For NIP-57 zap receipts (kind 9735), extracts the actual zapper from uppercase P
 * or embedded zap-request description rather than the LNURL provider pubkey.
 */
export function extractEventActors(ev: Pick<NostrEvent, "kind" | "pubkey" | "tags">): {
  sender: string;
  mentions: string[];
} {
  let sender = typeof ev.pubkey === "string" ? ev.pubkey.toLowerCase() : "";
  const mentions: string[] = [];
  const seenMention = new Set<string>();
  const tags = Array.isArray(ev.tags) ? ev.tags : [];

  if (ev.kind === 9735) {
    let zapSender = "";
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      if (!Array.isArray(t) || t.length < 2) continue;
      if (t[0] === "P" && typeof t[1] === "string" && HEX_64.test(t[1])) {
        zapSender = t[1].toLowerCase();
        break;
      }
    }
    if (!zapSender) {
      for (let i = 0; i < tags.length; i++) {
        const t = tags[i];
        if (Array.isArray(t) && t[0] === "description" && typeof t[1] === "string" && t[1].length < 16_000) {
          try {
            const parsed = JSON.parse(t[1]) as { pubkey?: unknown };
            if (typeof parsed.pubkey === "string" && HEX_64.test(parsed.pubkey)) {
              zapSender = parsed.pubkey.toLowerCase();
            }
          } catch {
            // ignore malformed zap description
          }
          break;
        }
      }
    }
    if (zapSender) sender = zapSender;
  }

  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    if (!Array.isArray(t) || t[0] !== "p" || typeof t[1] !== "string") continue;
    if (!HEX_64.test(t[1])) continue;
    const pk = t[1].toLowerCase();
    if (pk !== sender && !seenMention.has(pk)) {
      seenMention.add(pk);
      mentions.push(pk);
      if (mentions.length >= 12) break;
    }
  }

  return { sender, mentions };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type QueuedEffect =
  | { type: "twinkle"; nodeIdx: number; category: LiveEventCategory; fromP2P: boolean }
  | { type: "mention"; srcIdx: number; dstIdx: number; category: LiveEventCategory; fromP2P: boolean };

/**
 * Live Nostr activity visualizer backed by nostr-pubsub (`NostrRuntime`) across
 * both Nostr relays and P2P FIPS/WebRTC pubsub. Pre-filters out-of-graph events
 * before Schnorr signature verification and paces visual effects smoothly.
 */
export class LiveNostrActivityStream {
  private callbacks: LiveActivityCallbacks;
  private pubKeyToIndex = new Map<string, number>();
  private mode: LiveStreamMode = "off";

  private runtime: NostrRuntime | null = null;
  private sub: RuntimeSubscription | null = null;
  private p2pCleanup: (() => Promise<void>) | null = null;
  private p2pPeerCount = 0;

  private seenIds = new Set<string>();
  private queue: QueuedEffect[] = [];
  private dripTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private totalMatched = 0;
  private p2pMatched = 0;
  private generation = 0;
  private destroyed = false;

  constructor(callbacks: LiveActivityCallbacks) {
    this.callbacks = callbacks;
    void warmupVerifier().catch(() => {});
  }

  setGraphIndex(pubKeys: readonly string[]): void {
    const map = new Map<string, number>();
    for (let i = 0; i < pubKeys.length; i++) {
      map.set(pubKeys[i].toLowerCase(), i);
    }
    this.pubKeyToIndex = map;
    // Drop queued indices that referred to the previous graph layout
    this.queue.length = 0;
  }

  setMode(mode: LiveStreamMode): void {
    if (this.destroyed || this.mode === mode) return;
    this.mode = mode;
    void this.restart();
  }

  private async restart(): Promise<void> {
    const gen = ++this.generation;
    await Promise.all([this.teardown(), warmupVerifier().catch(() => false)]);
    if (this.destroyed || gen !== this.generation || this.mode === "off") {
      this.emitStats();
      return;
    }

    const useRelays = this.mode === "live" || this.mode === "all";
    const relays = useRelays ? [...LIVE_NOSTR_RELAYS] : [];

    // Graph-aware verifier: reject irrelevant out-of-graph events in O(1) before crypto,
    // and cryptographically verify every event that will actually render on the galaxy.
    const runtime = new NostrRuntime({
      relays,
      verifyEvent: (ev) => {
        if (this.pubKeyToIndex.size === 0) return false;
        const { sender, mentions } = extractEventActors(ev);
        let relevant = Boolean(sender && this.pubKeyToIndex.has(sender));
        if (!relevant) {
          for (let i = 0; i < mentions.length; i++) {
            if (this.pubKeyToIndex.has(mentions[i])) {
              relevant = true;
              break;
            }
          }
        }
        if (!relevant) return false;
        return verifyNostrEventFast(ev);
      },
      maxSeenEventsPerSubscription: MAX_SEEN_IDS,
      onError: () => {
        // Non-fatal relay disconnects are expected on public Nostr relays
      },
    });
    this.runtime = runtime;

    const nowSec = Math.floor(Date.now() / 1000);
    const filters: NostrFilter[] =
      this.mode === "all"
        ? [
            { kinds: SOCIAL_LIVE_KINDS, since: nowSec - 25, limit: 35 },
            { since: nowSec },
          ]
        : [{ kinds: SOCIAL_LIVE_KINDS, since: nowSec - 25, limit: 35 }];

    this.sub = runtime.subscribe(
      filters,
      {
        onEvent: (ev, info) => {
          if (this.destroyed || gen !== this.generation) return;
          this.handleVerifiedEvent(ev, info.source);
        },
        onError: () => {},
      },
      { cache: "network-only" }
    );

    // Smoothly pace visual bursts at ~18 visual actions/sec max (55ms tick)
    this.dripTimer = setInterval(() => this.drainOne(), 55);
    this.statsTimer = setInterval(() => this.emitStats(), 1500);
    this.emitStats();

    // Start P2P nostr-pubsub mesh (FIPS/WebRTC) in background alongside relays
    void this.startP2P(runtime, gen);
  }

  private async startP2P(runtime: NostrRuntime, gen: number): Promise<void> {
    try {
      const {
        createBrowserHashtreeFipsProvider,
        openBrowserAnnouncements,
        supportsBrowserHashtreeFips,
      } = await import("@hashtree/fips-transport/browser");
      if (this.destroyed || gen !== this.generation || !supportsBrowserHashtreeFips()) {
        return;
      }

      const secretBytes = generateSecretKey();
      const secretHex = bytesToHex(secretBytes);
      const deviceAuthor = getPublicKey(secretBytes);

      const announcements = await openBrowserAnnouncements(
        deviceAuthor,
        P2P_DISCOVERY_APP,
        P2P_DISCOVERY_RELAYS,
        undefined,
        () => {}
      );
      if (this.destroyed || gen !== this.generation) {
        await announcements.close().catch(() => {});
        return;
      }

      const { discovery } = announcements;
      const provider = await createBrowserHashtreeFipsProvider({
        relays: P2P_DISCOVERY_RELAYS,
        discoveryApp: P2P_DISCOVERY_APP,
        deviceSecretKey: secretHex,
        localStore: new MemoryStore(),
        skipLocalLookup: true,
        skipLocalCacheWrite: true,
        maxConnections: 4,
        iceGatherTimeoutMs: 2_000,
        discoveryProvider: {
          publish: (event) => discovery.publish(event),
          subscribe: (filter, deliver) =>
            discovery.subscribe(
              (filter.authors?.length
                ? filter
                : { ...filter, limit: Math.min(filter.limit ?? Infinity, 8) }) as Parameters<
                typeof discovery.subscribe
              >[0],
              deliver
            ),
        },
      });
      if (this.destroyed || gen !== this.generation) {
        await provider.stop().catch(() => {});
        await announcements.close().catch(() => {});
        return;
      }

      const pubsub = new FipsNostrPubsubClient({
        node: provider.node,
        localPeerId: provider.localPeerId,
        peers: () => provider.listConnectedPeerIds(),
        role: "receiver",
        allowedKinds: P2P_ALLOWED_KINDS,
        retainedEventReader: announcements.retained,
      }).start();

      const receiver = new FipsNostrPubsubEventSource(pubsub);
      announcements.attach(receiver);

      const peerFeed: RuntimeSource & { close(): void } = await openPublicPeerFeedSource(
        receiver,
        [{ type: "latest", kinds: SOCIAL_LIVE_KINDS }]
      );

      if (this.destroyed || gen !== this.generation) {
        peerFeed.close();
        await pubsub.stop().catch(() => {});
        await provider.stop().catch(() => {});
        await announcements.close().catch(() => {});
        return;
      }

      runtime.addSource(peerFeed);

      const updatePeers = () => {
        if (this.destroyed || gen !== this.generation) return;
        this.p2pPeerCount = provider.listConnectedPeerIds().length;
        this.emitStats();
      };
      const offPeer = provider.node.on("peer", updatePeers);
      updatePeers();

      this.p2pCleanup = async () => {
        offPeer();
        this.p2pPeerCount = 0;
        runtime.removeSource(peerFeed.id);
        peerFeed.close();
        await pubsub.stop().catch(() => {});
        await provider.stop().catch(() => {});
        await announcements.close().catch(() => {});
      };
    } catch {
      // P2P FIPS mesh is best-effort; relays keep streaming seamlessly if WebRTC/FIPS is blocked
    }
  }

  private handleVerifiedEvent(ev: NostrEvent, source: string): void {
    if (!ev.id || this.seenIds.has(ev.id)) return;
    if (this.seenIds.size >= MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    this.seenIds.add(ev.id);

    const map = this.pubKeyToIndex;
    if (map.size === 0) return;

    const { sender, mentions } = extractEventActors(ev);
    const senderIdx = sender ? (map.get(sender) ?? -1) : -1;
    const category = classifyEventCategory(ev.kind);
    const fromP2P = !source.startsWith("ws://") && !source.startsWith("wss://");

    const visibleTargets: number[] = [];
    for (let i = 0; i < mentions.length && visibleTargets.length < MAX_TARGETS_PER_EVENT; i++) {
      const idx = map.get(mentions[i]);
      if (idx !== undefined && idx !== senderIdx) {
        visibleTargets.push(idx);
      }
    }

    if (senderIdx >= 0 && visibleTargets.length > 0) {
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      for (let i = 0; i < visibleTargets.length; i++) {
        this.enqueue({
          type: "mention",
          srcIdx: senderIdx,
          dstIdx: visibleTargets[i],
          category,
          fromP2P,
        });
      }
    } else if (senderIdx >= 0) {
      // Author has no #p recipient in the graph -> twinkle their star
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      this.enqueue({ type: "twinkle", nodeIdx: senderIdx, category, fromP2P });
    } else if (visibleTargets.length > 0) {
      // External author mentioned/zapped a star in our graph -> twinkle the recipient star
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      this.enqueue({ type: "twinkle", nodeIdx: visibleTargets[0], category, fromP2P });
    }
  }

  private enqueue(effect: QueuedEffect): void {
    if (this.queue.length >= MAX_QUEUE_DEPTH) {
      this.queue.shift();
    }
    this.queue.push(effect);
  }

  private drainOne(): void {
    const item = this.queue.shift();
    if (!item) return;
    if (item.type === "mention") {
      this.callbacks.onMention(item.srcIdx, item.dstIdx, item.category, item.fromP2P);
    } else {
      this.callbacks.onTwinkle(item.nodeIdx, item.category, item.fromP2P);
    }
  }

  private emitStats(): void {
    if (this.destroyed) return;
    let connectedRelays = 0;
    const relayStats = this.runtime?.getRelayStats() ?? [];
    for (let i = 0; i < relayStats.length; i++) {
      if (relayStats[i].connected) connectedRelays++;
    }
    this.callbacks.onStats?.({
      mode: this.mode,
      connectedRelays,
      totalRelays: this.mode === "live" || this.mode === "all" ? LIVE_NOSTR_RELAYS.length : 0,
      peerCount: this.p2pPeerCount,
      totalMatched: this.totalMatched,
      p2pMatched: this.p2pMatched,
    });
  }

  private async teardown(): Promise<void> {
    if (this.dripTimer !== null) {
      clearInterval(this.dripTimer);
      this.dripTimer = null;
    }
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.queue.length = 0;
    this.sub?.close();
    this.sub = null;

    const cleanupP2P = this.p2pCleanup;
    this.p2pCleanup = null;
    if (cleanupP2P) {
      await cleanupP2P().catch(() => {});
    }

    const rt = this.runtime;
    this.runtime = null;
    if (rt) {
      await rt.close().catch(() => {});
    }
    this.p2pPeerCount = 0;
  }

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    void this.teardown();
  }
}
