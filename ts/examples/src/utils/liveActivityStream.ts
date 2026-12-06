import { MemoryStore } from "@hashtree/core";
import {
  FipsNostrPubsubClient,
  FipsNostrPubsubEventSource,
  NostrRuntime,
  openPublicPeerFeedSource,
  type NostrEvent,
  type NostrFilter,
  type RuntimeEventHeader,
  type RuntimeSource,
  type RuntimeSubscription,
} from "nostr-pubsub";
import { warmupVerifier } from "nostr-pubsub/verify";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { ProfileEntry } from "../worker/protocol";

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

export type LiveEventIcon =
  | "note"
  | "photo"
  | "video"
  | "article"
  | "listing"
  | "zap"
  | "reaction"
  | "repost"
  | "follow"
  | "other";

export interface LiveEventPreview {
  kind: number;
  icon: LiveEventIcon;
  text?: string;
  reactionEmoji?: string;
}

export interface LiveActivityCallbacks {
  onTwinkle: (
    nodeIndex: number,
    category: LiveEventCategory,
    fromP2P: boolean,
    preview?: LiveEventPreview
  ) => void;
  onMention: (
    srcIndex: number,
    dstIndex: number,
    category: LiveEventCategory,
    fromP2P: boolean,
    preview?: LiveEventPreview
  ) => void;
  onProfile?: (profile: ProfileEntry) => void;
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
const SOCIAL_LIVE_KINDS = [0, 1, 6, 7, 16, 20, 21, 22, 1111, 9735, 30023, 30402];
const P2P_ALLOWED_KINDS = [0, 1, 3, 6, 7, 16, 20, 21, 22, 1111, 9735, 30023, 30402, 37195];
const MAX_PROFILE_CONTENT_BYTES = 256_000;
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
  if (
    kind === 1 ||
    kind === 1111 ||
    kind === 20 ||
    kind === 21 ||
    kind === 22 ||
    kind === 30023 ||
    kind === 30024 ||
    kind === 30402
  ) {
    return "note";
  }
  return "other";
}

function truncatePreview(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("").trimEnd() + "…" : text;
}

function findTagValue(tags: readonly string[][] | undefined, names: readonly string[]): string {
  if (!Array.isArray(tags)) return "";
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    if (Array.isArray(t) && names.includes(t[0]) && typeof t[1] === "string" && t[1].trim()) {
      return t[1].trim();
    }
  }
  return "";
}

/** Lightweight bolt11 HRP amount parser (returns integer sats or null). */
export function parseBolt11Sats(invoice: string): number | null {
  const norm = invoice.trim().toLowerCase();
  const sep = norm.lastIndexOf("1");
  if (sep < 5) return null;
  const match = norm.slice(0, sep).match(/^ln(?:bc|tb|bcrt|sb)(\d+)([munp]?)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  let millisats: number;
  switch (match[2]) {
    case "m":
      millisats = amount * 100_000_000;
      break;
    case "u":
      millisats = amount * 100_000;
      break;
    case "n":
      millisats = amount * 100;
      break;
    case "p":
      millisats = amount % 10 === 0 ? amount / 10 : 0;
      break;
    default:
      millisats = amount * 100_000_000_000;
  }
  const sats = Math.floor(millisats / 1000);
  return sats > 0 ? sats : null;
}

function formatCompactSats(sats: number): string {
  if (sats >= 1_000_000) return `${(sats / 1_000_000).toFixed(1)}M sats`;
  if (sats >= 10_000) return `${Math.round(sats / 1_000)}k sats`;
  if (sats >= 1_000) return `${(sats / 1_000).toFixed(1).replace(/\.0$/, "")}k sats`;
  return `${sats} sats`;
}

function cleanSnippet(raw: string, maxChars = 46): string | undefined {
  if (!raw) return undefined;
  const hasImage = /https?:\/\/\S+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?\S*)?/i.test(raw);
  const hasVideo = /https?:\/\/\S+\.(?:mp4|mov|webm|m3u8)(?:\?\S*)?/i.test(raw);

  // Strip nostr: bech32 references and bare URLs when readable text exists beside them
  const withoutRefs = raw
    .replace(/(?:nostr:)?(?:npub|nprofile|note|nevent|naddr)1[a-z0-9]{20,}/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (withoutRefs) {
    return truncatePreview(withoutRefs, maxChars);
  }
  if (hasVideo) return "Video";
  if (hasImage) return "Photo";
  const urlMatch = raw.match(/https?:\/\/([^/\s]+)/i);
  if (urlMatch?.[1]) return truncatePreview(urlMatch[1].replace(/^www\./i, ""), maxChars);
  return undefined;
}

/**
 * Extract a tiny, human-readable preview & semantic icon for known Nostr event kinds
 * (aligned with iris-social: kinds 1, 6, 7, 16, 20, 21, 22, 1111, 9735, 30023, 30024, 30402, 3).
 */
export function extractEventPreview(
  ev: Pick<NostrEvent, "kind" | "content" | "tags">
): LiveEventPreview {
  const content = typeof ev.content === "string" ? ev.content : "";
  const tags = Array.isArray(ev.tags) ? ev.tags : [];

  if (ev.kind === 9735) {
    const bolt11 = findTagValue(tags, ["bolt11"]);
    const sats = bolt11 ? parseBolt11Sats(bolt11) : null;
    let comment = "";
    const desc = findTagValue(tags, ["description"]);
    if (desc && desc.length < 16_000) {
      try {
        const parsed = JSON.parse(desc) as { content?: unknown };
        if (typeof parsed.content === "string") {
          comment = cleanSnippet(parsed.content, 30) ?? "";
        }
      } catch {
        // ignore malformed zap request JSON
      }
    }
    const satsStr = sats ? formatCompactSats(sats) : "";
    const text = satsStr && comment ? `${satsStr} · ${comment}` : satsStr || comment || undefined;
    return { kind: ev.kind, icon: "zap", text };
  }

  if (ev.kind === 7) {
    const trimmed = content.trim();
    if (!trimmed || trimmed === "+") {
      return { kind: ev.kind, icon: "reaction" };
    }
    if (trimmed === "-") {
      return { kind: ev.kind, icon: "reaction", reactionEmoji: "👎" };
    }
    // Custom emoji shortcodes like :pepe: fall back to heart; actual unicode emoji renders directly
    if (!/^:[a-z0-9_+-]+:$/i.test(trimmed) && Array.from(trimmed).length <= 4) {
      return { kind: ev.kind, icon: "reaction", reactionEmoji: trimmed };
    }
    return { kind: ev.kind, icon: "reaction" };
  }

  if (ev.kind === 6 || ev.kind === 16) {
    let snippet: string | undefined;
    const trimmed = content.trim();
    if (trimmed.startsWith("{") && trimmed.length < 32_000) {
      try {
        const inner = JSON.parse(trimmed) as { content?: unknown };
        if (typeof inner.content === "string") {
          snippet = cleanSnippet(inner.content, 40);
        }
      } catch {
        // ignore malformed embedded repost JSON
      }
    }
    return { kind: ev.kind, icon: "repost", text: snippet };
  }

  if (ev.kind === 20) {
    const title = findTagValue(tags, ["title", "alt"]);
    return {
      kind: ev.kind,
      icon: "photo",
      text: (title ? truncatePreview(title, 44) : cleanSnippet(content, 44)) || "Photo",
    };
  }

  if (ev.kind === 21 || ev.kind === 22) {
    const title = findTagValue(tags, ["title", "alt"]);
    return {
      kind: ev.kind,
      icon: "video",
      text: (title ? truncatePreview(title, 44) : cleanSnippet(content, 44)) || "Video",
    };
  }

  if (ev.kind === 30023 || ev.kind === 30024) {
    const title = findTagValue(tags, ["title", "summary"]);
    return {
      kind: ev.kind,
      icon: "article",
      text: (title ? truncatePreview(title, 46) : cleanSnippet(content, 46)) || "Article",
    };
  }

  if (ev.kind === 30402) {
    const title = findTagValue(tags, ["title"]);
    const priceTag = tags.find((t) => Array.isArray(t) && t[0] === "price" && t[1]);
    const priceStr = priceTag ? [priceTag[1], priceTag[2]].filter(Boolean).join(" ") : "";
    const text =
      title && priceStr
        ? truncatePreview(`${title} (${priceStr})`, 46)
        : title
          ? truncatePreview(title, 46)
          : cleanSnippet(content, 46) || "Listing";
    return { kind: ev.kind, icon: "listing", text };
  }

  if (ev.kind === 1 || ev.kind === 1111) {
    const subject = findTagValue(tags, ["subject", "title"]);
    return {
      kind: ev.kind,
      icon: "note",
      text: subject ? truncatePreview(subject, 46) : cleanSnippet(content, 46),
    };
  }

  if (ev.kind === 3) {
    return { kind: ev.kind, icon: "follow", text: "updated follows" };
  }

  return { kind: ev.kind, icon: "other", text: `kind ${ev.kind}` };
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

function skipJsonWs(s: string, pos: number): number {
  const len = s.length;
  while (pos < len) {
    const c = s.charCodeAt(pos);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    pos++;
  }
  return pos;
}

function readLowerHex64At(s: string, start: number): string | null {
  const end = start + 64;
  if (end > s.length) return null;
  let hasUpper = false;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) continue;
    if (c >= 65 && c <= 70) {
      hasUpper = true;
      continue;
    }
    return null;
  }
  const slice = s.slice(start, end);
  return hasUpper ? slice.toLowerCase() : slice;
}

function hasVisibleHexTagInRawJson(
  rawJson: string,
  tagLiteral: '"p"' | '"P"',
  pubKeyToIndex: ReadonlyMap<string, number>,
  hiddenPubKeys?: ReadonlySet<string>
): boolean {
  const hasHidden = hiddenPubKeys !== undefined && hiddenPubKeys.size > 0;
  let searchFrom = 0;
  while (true) {
    const idx = rawJson.indexOf(tagLiteral, searchFrom);
    if (idx === -1) return false;
    searchFrom = idx + tagLiteral.length;
    let pos = skipJsonWs(rawJson, searchFrom);
    if (pos >= rawJson.length || rawJson.charCodeAt(pos) !== 44) continue; // ','
    pos = skipJsonWs(rawJson, pos + 1);
    if (pos >= rawJson.length || rawJson.charCodeAt(pos) !== 34) continue; // '"'
    const pk = readLowerHex64At(rawJson, pos + 1);
    if (pk === null || rawJson.charCodeAt(pos + 65) !== 34) continue;
    if (pubKeyToIndex.has(pk) && !(hasHidden && hiddenPubKeys.has(pk))) return true;
  }
}

function hasVisibleEscapedPubkeyInRawJson(
  rawJson: string,
  pubKeyToIndex: ReadonlyMap<string, number>,
  hiddenPubKeys?: ReadonlySet<string>
): boolean {
  const hasHidden = hiddenPubKeys !== undefined && hiddenPubKeys.size > 0;
  const marker = '\\"pubkey\\"';
  let searchFrom = 0;
  while (true) {
    const idx = rawJson.indexOf(marker, searchFrom);
    if (idx === -1) return false;
    searchFrom = idx + marker.length;
    let pos = skipJsonWs(rawJson, searchFrom);
    if (pos >= rawJson.length || rawJson.charCodeAt(pos) !== 58) continue; // ':'
    pos = skipJsonWs(rawJson, pos + 1);
    if (rawJson.charCodeAt(pos) !== 92 || rawJson.charCodeAt(pos + 1) !== 34) continue; // '\"'
    const pk = readLowerHex64At(rawJson, pos + 2);
    if (pk === null || rawJson.charCodeAt(pos + 66) !== 92 || rawJson.charCodeAt(pos + 67) !== 34) {
      continue;
    }
    if (pubKeyToIndex.has(pk) && !(hasHidden && hiddenPubKeys.has(pk))) return true;
  }
}

/**
 * Sound pre-`JSON.parse` relevance check for `NostrRuntimeOptions.beforeParse`.
 * Drops out-of-graph relay frames (including stranger kind 0 metadata and non-mentioning
 * notes/reactions/zaps) before `JSON.parse`, while conservatively passing ambiguous or
 * non-relay frames through to exact tag inspection in `beforeVerify`.
 */
export function isRawEventRelevantToGraph(
  header: RuntimeEventHeader,
  rawJson: string | undefined,
  pubKeyToIndex: ReadonlyMap<string, number>,
  hiddenPubKeys?: ReadonlySet<string>
): boolean {
  if (pubKeyToIndex.size === 0) return false;
  const hasHidden = hiddenPubKeys !== undefined && hiddenPubKeys.size > 0;
  const pk = header.pubkey.length === 64 ? header.pubkey.toLowerCase() : "";

  if (header.kind !== 9735 && pk) {
    if (hasHidden && hiddenPubKeys.has(pk)) return false;
    if (pubKeyToIndex.has(pk)) return true;
  }
  if (header.kind === 0) return false;
  if (rawJson === undefined) return true;

  if (header.kind === 9735) {
    if (pk && pubKeyToIndex.has(pk) && !(hasHidden && hiddenPubKeys.has(pk))) return true;
    if (
      hasVisibleHexTagInRawJson(rawJson, '"p"', pubKeyToIndex, hiddenPubKeys) ||
      hasVisibleHexTagInRawJson(rawJson, '"P"', pubKeyToIndex, hiddenPubKeys) ||
      hasVisibleEscapedPubkeyInRawJson(rawJson, pubKeyToIndex, hiddenPubKeys)
    ) {
      return true;
    }
    // Conservative pass-through if unicode escapes could mask tag names or embedded pubkey.
    return (
      rawJson.includes("\\u0070") ||
      rawJson.includes("\\u0050") ||
      (rawJson.includes('"description"') && rawJson.includes("\\u"))
    );
  }

  if (hasVisibleHexTagInRawJson(rawJson, '"p"', pubKeyToIndex, hiddenPubKeys)) return true;
  return rawJson.includes("\\u0070");
}

/**
 * Zero-allocation pre-verification relevance check for `NostrRuntimeOptions.beforeVerify`.
 * Rejects out-of-graph events before event cloning, hashing, or Schnorr signature verification.
 */
export function isEventRelevantToGraph(
  ev: Pick<NostrEvent, "kind" | "pubkey" | "tags">,
  pubKeyToIndex: ReadonlyMap<string, number>,
  hiddenPubKeys?: ReadonlySet<string>
): boolean {
  if (pubKeyToIndex.size === 0) return false;
  const hasHidden = hiddenPubKeys !== undefined && hiddenPubKeys.size > 0;
  const rawPubkey = typeof ev.pubkey === "string" ? ev.pubkey : "";
  const lowerPubkey = rawPubkey.length === 64 ? rawPubkey.toLowerCase() : "";

  if (ev.kind !== 9735 && lowerPubkey) {
    if (hasHidden && hiddenPubKeys.has(lowerPubkey)) return false;
    if (pubKeyToIndex.has(lowerPubkey)) return true;
  }
  // Kind 0 profile metadata only updates the author's own profile in the graph.
  if (ev.kind === 0) return false;

  const tags = Array.isArray(ev.tags) ? ev.tags : null;
  if (!tags) return false;

  let matchedVisible = false;
  let sawZapSender = false;
  let zapDescription: string | undefined;
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    if (!Array.isArray(t) || t.length < 2 || typeof t[1] !== "string") continue;
    const tagName = t[0];
    if (tagName === "p" && t[1].length === 64) {
      const targetPk = t[1].toLowerCase();
      if (pubKeyToIndex.has(targetPk) && !(hasHidden && hiddenPubKeys.has(targetPk))) {
        if (ev.kind !== 9735 || !hasHidden) return true;
        matchedVisible = true;
      }
    } else if (ev.kind === 9735) {
      if (!sawZapSender && tagName === "P" && t[1].length === 64 && HEX_64.test(t[1])) {
        sawZapSender = true;
        const zapSender = t[1].toLowerCase();
        if (hasHidden && hiddenPubKeys.has(zapSender)) return false;
        if (pubKeyToIndex.has(zapSender)) {
          if (!hasHidden) return true;
          matchedVisible = true;
        }
      } else if (zapDescription === undefined && tagName === "description" && t[1].length < 16_000) {
        zapDescription = t[1];
      }
    }
  }

  if (ev.kind === 9735 && !sawZapSender) {
    if (zapDescription !== undefined) {
      try {
        const parsed = JSON.parse(zapDescription) as { pubkey?: unknown };
        if (typeof parsed.pubkey === "string" && parsed.pubkey.length === 64 && HEX_64.test(parsed.pubkey)) {
          const descSender = parsed.pubkey.toLowerCase();
          if (hasHidden && hiddenPubKeys.has(descSender)) return false;
          if (pubKeyToIndex.has(descSender)) return true;
          return matchedVisible;
        }
      } catch {
        // ignore malformed zap description
      }
    }
    if (lowerPubkey) {
      if (hasHidden && hiddenPubKeys.has(lowerPubkey)) return false;
      if (pubKeyToIndex.has(lowerPubkey)) return true;
    }
  }

  return matchedVisible;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type QueuedEffect =
  | {
      type: "twinkle";
      nodeIdx: number;
      category: LiveEventCategory;
      fromP2P: boolean;
      preview: LiveEventPreview;
    }
  | {
      type: "mention";
      srcIdx: number;
      dstIdx: number;
      category: LiveEventCategory;
      fromP2P: boolean;
      preview: LiveEventPreview;
    };

/**
 * Live Nostr activity visualizer backed by nostr-pubsub (`NostrRuntime`) across
 * both Nostr relays and P2P FIPS/WebRTC pubsub. Pre-filters out-of-graph events
 * before Schnorr signature verification and paces visual effects smoothly.
 */
export class LiveNostrActivityStream {
  private callbacks: LiveActivityCallbacks;
  private pubKeyToIndex = new Map<string, number>();
  private hiddenPubKeys = new Set<string>();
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

  setGraphIndex(pubKeys: readonly string[], hiddenPubKeys?: readonly string[]): void {
    const hidden = new Set<string>();
    if (hiddenPubKeys) {
      for (let i = 0; i < hiddenPubKeys.length; i++) {
        hidden.add(hiddenPubKeys[i].toLowerCase());
      }
    }
    const map = new Map<string, number>();
    for (let i = 0; i < pubKeys.length; i++) {
      const pk = pubKeys[i].toLowerCase();
      if (!hidden.has(pk)) {
        map.set(pk, i);
      }
    }
    this.hiddenPubKeys = hidden;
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

    // Graph-aware pre-parse + pre-verification filters: drop out-of-graph relay frames
    // before JSON.parse, and confirm exact parsed tags before hashing or Schnorr verification;
    // accepted events still undergo full freestanding WASM signature verification in NostrRuntime.
    const runtime = new NostrRuntime({
      relays,
      beforeParse: (header, rawJson) =>
        isRawEventRelevantToGraph(header, rawJson, this.pubKeyToIndex, this.hiddenPubKeys),
      beforeVerify: (ev) => isEventRelevantToGraph(ev, this.pubKeyToIndex, this.hiddenPubKeys),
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
    if (sender && this.hiddenPubKeys.has(sender)) return;
    const senderIdx = sender ? (map.get(sender) ?? -1) : -1;

    // Live kind 0 profile metadata: update local cache & graph labels without cluttering twinkle bursts
    if (ev.kind === 0) {
      if (
        senderIdx >= 0 &&
        typeof ev.content === "string" &&
        ev.content.length <= MAX_PROFILE_CONTENT_BYTES
      ) {
        try {
          const parsed = JSON.parse(ev.content) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>;
            const name =
              (typeof record.display_name === "string" && record.display_name.trim()) ||
              (typeof record.name === "string" && record.name.trim()) ||
              (typeof record.username === "string" && record.username.trim()) ||
              "";
            this.callbacks.onProfile?.({
              pubKey: sender,
              name,
              nip05: typeof record.nip05 === "string" ? record.nip05 : undefined,
              picture: typeof record.picture === "string" ? record.picture : undefined,
              about: typeof record.about === "string" ? record.about : undefined,
              website: typeof record.website === "string" ? record.website : undefined,
            });
          }
        } catch {
          // ignore malformed kind 0 JSON
        }
      }
      return;
    }

    const category = classifyEventCategory(ev.kind);
    const preview = extractEventPreview(ev);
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
          preview,
        });
      }
    } else if (senderIdx >= 0) {
      // Author has no #p recipient in the graph -> twinkle their star
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      this.enqueue({ type: "twinkle", nodeIdx: senderIdx, category, fromP2P, preview });
    } else if (visibleTargets.length > 0) {
      // External author mentioned/zapped a star in our graph -> twinkle the recipient star
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      this.enqueue({ type: "twinkle", nodeIdx: visibleTargets[0], category, fromP2P, preview });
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
      this.callbacks.onMention(
        item.srcIdx,
        item.dstIdx,
        item.category,
        item.fromP2P,
        item.preview
      );
    } else {
      this.callbacks.onTwinkle(item.nodeIdx, item.category, item.fromP2P, item.preview);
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
