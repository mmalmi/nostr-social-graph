import { stripNostrReferences } from "@iris/nostr-content/references";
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
import * as nip19 from "nostr-tools/nip19";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrListEvent, ProfileEntry } from "../worker/protocol";
import { extractReactionDisplay } from "./noteParser";
import { DEFAULT_GRAPH_RELAYS, normalizeRelayUrl, settingsStore } from "./settings";
import {
  publishLiveNetworkStatus,
  type RelayConnectionState,
} from "./liveNetworkStatus";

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
  | "unfollow"
  | "mute"
  | "other";

export interface LiveEventPreview {
  kind: number;
  icon: LiveEventIcon;
  text?: string;
  zapSats?: number;
  zapComment?: string;
  reactionEmoji?: string;
  reactionShortcode?: string;
  reactionEmojiUrl?: string;
  irisUrl?: string;
  eventId?: string;
  targetPubKey?: string;
  event?: NostrEvent;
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
  onListEvent?: (event: NostrListEvent) => void;
  onStats?: (stats: LiveActivityStats) => void;
}

export interface LiveActivityStreamOptions {
  relays?: readonly string[];
  enableP2P?: boolean;
  websocketImplementation?: typeof WebSocket;
}

// High-signal public relays + Iris discovery relay for nostr-pubsub.
export const LIVE_NOSTR_RELAYS = DEFAULT_GRAPH_RELAYS;

const P2P_DISCOVERY_RELAYS = [
  "wss://temp.iris.to",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://nos.lol",
];

const P2P_DISCOVERY_APP = "iris-social-v1";
export const SOCIAL_LIVE_KINDS = [0, 1, 3, 6, 7, 16, 20, 21, 22, 1111, 9735, 10000, 30023, 30402];
export const P2P_ALLOWED_KINDS = [
  0, 1, 3, 6, 7, 16, 20, 21, 22, 1111, 9735, 10000, 30023, 30402, 37195,
];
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

  // Strip nostr: and @ bech32 references and bare URLs when readable text exists beside them
  const withoutRefs = stripNostrReferences(raw, { includeBare: true })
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

const IRIS_SOCIAL_ORIGIN = "https://social.iris.to";

/**
 * Build a direct https://social.iris.to/<bech32> link for a Nostr event:
 * - Notes / replies / media -> note1...
 * - Long-form articles / listings (30000..39999) -> naddr1...
 * - Reactions (7), reposts (6/16), zaps (9735) -> target post from #e (note1) or #a (naddr1)
 */
export function buildIrisEventUrl(
  ev: Pick<NostrEvent, "kind" | "tags"> & { id?: string; pubkey?: string }
): string | undefined {
  const tags = Array.isArray(ev.tags) ? ev.tags : [];
  const kind = ev.kind;

  if (kind === 0 || kind === 3 || kind === 10000) return undefined;

  const encodeAddrTag = (addrVal: string): string | undefined => {
    const firstColon = addrVal.indexOf(":");
    const secondColon = firstColon >= 0 ? addrVal.indexOf(":", firstColon + 1) : -1;
    if (firstColon <= 0 || secondColon <= firstColon + 1) return undefined;
    const addrKind = Number(addrVal.slice(0, firstColon));
    const addrPubkey = addrVal.slice(firstColon + 1, secondColon).toLowerCase();
    const identifier = addrVal.slice(secondColon + 1);
    if (!Number.isInteger(addrKind) || !HEX_64.test(addrPubkey)) return undefined;
    try {
      return `${IRIS_SOCIAL_ORIGIN}/${nip19.naddrEncode({
        kind: addrKind,
        pubkey: addrPubkey,
        identifier,
      })}`;
    } catch {
      return undefined;
    }
  };

  if (kind === 6 || kind === 7 || kind === 16 || kind === 9735) {
    let targetEventId = "";
    let targetAddr = "";
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      if (!Array.isArray(t) || typeof t[1] !== "string") continue;
      if (t[0] === "e" && HEX_64.test(t[1])) {
        if (t[3] !== "mention" || !targetEventId) {
          targetEventId = t[1].toLowerCase();
        }
      } else if (t[0] === "a" && !targetAddr) {
        targetAddr = t[1];
      }
    }
    if (targetEventId) {
      try {
        return `${IRIS_SOCIAL_ORIGIN}/${nip19.noteEncode(targetEventId)}`;
      } catch {
        return undefined;
      }
    }
    if (targetAddr) {
      return encodeAddrTag(targetAddr);
    }
    return undefined;
  }

  if (kind >= 30000 && kind < 40000 && typeof ev.pubkey === "string" && HEX_64.test(ev.pubkey)) {
    const dTag = findTagValue(tags, ["d"]);
    if (dTag) {
      try {
        return `${IRIS_SOCIAL_ORIGIN}/${nip19.naddrEncode({
          kind,
          pubkey: ev.pubkey.toLowerCase(),
          identifier: dTag,
        })}`;
      } catch {
        // fall through to nevent
      }
    }
  }

  if (typeof ev.id === "string" && HEX_64.test(ev.id)) {
    try {
      return `${IRIS_SOCIAL_ORIGIN}/${nip19.noteEncode(ev.id.toLowerCase())}`;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Extract a tiny, human-readable preview & semantic icon for known Nostr event kinds
 * (aligned with iris-social: kinds 1, 6, 7, 16, 20, 21, 22, 1111, 9735, 30023, 30024, 30402, 3).
 */
export function extractEventPreview(
  ev: Pick<NostrEvent, "kind" | "content" | "tags"> & { id?: string; pubkey?: string }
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
    return {
      kind: ev.kind,
      icon: "zap",
      text,
      zapSats: sats ?? undefined,
      zapComment: comment || undefined,
    };
  }

  if (ev.kind === 7) {
    const trimmed = content.trim();
    if (trimmed === "-") {
      return { kind: ev.kind, icon: "reaction", reactionEmoji: "👎" };
    }
    const display = extractReactionDisplay(content, tags);
    if (display.kind === "default-like") {
      return { kind: ev.kind, icon: "reaction" };
    }
    if (display.kind === "custom-emoji") {
      return {
        kind: ev.kind,
        icon: "reaction",
        reactionShortcode: display.shortcode,
        reactionEmojiUrl: display.url,
      };
    }
    return { kind: ev.kind, icon: "reaction", reactionEmoji: display.text };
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

  if (ev.kind === 10000) {
    return { kind: ev.kind, icon: "mute", text: "updated mutes" };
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

  // Contact lists (kind 3) and mute lists (kind 10000) hold full list memberships in #p tags,
  // not conversational mentions — never fan out mention arcs to arbitrary list entries.
  if (ev.kind === 3 || ev.kind === 10000) {
    return { sender, mentions };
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
  tagLiteral: '"P"',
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
 * Drops out-of-graph and overmuted frames BEFORE `JSON.parse` (and before Schnorr verification)
 * by requiring the actual author (or NIP-57 zapper for kind 9735) to be in our visible graph.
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

  if (header.kind !== 9735) {
    if (!pk) return false;
    if (hasHidden && hiddenPubKeys.has(pk)) return false;
    return pubKeyToIndex.has(pk);
  }

  // NIP-57 zap receipt: require the actual zapper (`P` tag or embedded description.pubkey)
  // to be an in-graph, non-overmuted user.
  if (rawJson === undefined) return true;
  if (pk && pubKeyToIndex.has(pk) && !(hasHidden && hiddenPubKeys.has(pk))) return true;
  if (
    hasVisibleHexTagInRawJson(rawJson, '"P"', pubKeyToIndex, hiddenPubKeys) ||
    hasVisibleEscapedPubkeyInRawJson(rawJson, pubKeyToIndex, hiddenPubKeys)
  ) {
    return true;
  }
  // Conservative pass-through if unicode escapes could mask the P tag or embedded pubkey.
  return (
    rawJson.includes("\\u0050") ||
    (rawJson.includes('"description"') && rawJson.includes("\\u"))
  );
}

/**
 * Ultra-fast pre-verification relevance check (runs in `NostrRuntime.beforeVerify` before
 * hashing/Schnorr verification): accepts an event ONLY when its actual author (or NIP-57
 * zap sender for kind 9735) is a non-overmuted user in the current visible graph.
 * Rejecting unknown out-of-graph authors prevents throwaway spam bots that mass-tag `#p`
 * graph members from leaking into live twinkles or getting misattributed to tagged victims.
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

  if (ev.kind !== 9735) {
    if (!lowerPubkey) return false;
    if (hasHidden && hiddenPubKeys.has(lowerPubkey)) return false;
    return pubKeyToIndex.has(lowerPubkey);
  }

  // NIP-57 zap receipt: require the actual zapper (`P` tag or embedded request `description.pubkey`)
  // to be an in-graph, non-overmuted user.
  const tags = Array.isArray(ev.tags) ? ev.tags : null;
  if (tags) {
    let zapDescription: string | undefined;
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      if (!Array.isArray(t) || t.length < 2 || typeof t[1] !== "string") continue;
      const tagName = t[0];
      if (tagName === "P" && t[1].length === 64 && HEX_64.test(t[1])) {
        const zapSender = t[1].toLowerCase();
        if (hasHidden && hiddenPubKeys.has(zapSender)) return false;
        return pubKeyToIndex.has(zapSender);
      } else if (zapDescription === undefined && tagName === "description" && t[1].length < 16_000) {
        zapDescription = t[1];
      }
    }
    if (zapDescription !== undefined) {
      try {
        const parsed = JSON.parse(zapDescription) as { pubkey?: unknown };
        if (
          typeof parsed.pubkey === "string" &&
          parsed.pubkey.length === 64 &&
          HEX_64.test(parsed.pubkey)
        ) {
          const descSender = parsed.pubkey.toLowerCase();
          if (hasHidden && hiddenPubKeys.has(descSender)) return false;
          return pubKeyToIndex.has(descSender);
        }
      } catch {
        // ignore malformed zap description
      }
    }
  }

  if (lowerPubkey) {
    if (hasHidden && hiddenPubKeys.has(lowerPubkey)) return false;
    return pubKeyToIndex.has(lowerPubkey);
  }

  return false;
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
  private options?: LiveActivityStreamOptions;
  private pubKeyToIndex: ReadonlyMap<string, number> = new Map<string, number>();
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
  private activeRelays: string[] = [];
  private activeP2PEnabled = true;
  private unsubscribeSettings: (() => void) | null = null;

  constructor(callbacks: LiveActivityCallbacks, options?: LiveActivityStreamOptions) {
    this.callbacks = callbacks;
    this.options = options;
    this.activeRelays = options?.relays ? [...options.relays] : settingsStore.getActiveRelays();
    this.activeP2PEnabled = options?.enableP2P ?? settingsStore.getState().enableP2P;
    if (!options?.relays || options.enableP2P === undefined) {
      this.unsubscribeSettings = settingsStore.subscribe(() => {
        const nextRelays = this.options?.relays
          ? [...this.options.relays]
          : settingsStore.getActiveRelays();
        const nextP2P = this.options?.enableP2P ?? settingsStore.getState().enableP2P;
        const relaysChanged = nextRelays.join(",") !== this.activeRelays.join(",");
        const p2pChanged = nextP2P !== this.activeP2PEnabled;
        this.activeRelays = nextRelays;
        this.activeP2PEnabled = nextP2P;
        if (!this.destroyed && this.mode !== "off" && (relaysChanged || p2pChanged)) {
          void this.restart();
        } else if (!this.destroyed) {
          this.emitStats();
        }
      });
    }
    void warmupVerifier().catch(() => {});
  }

  setGraphIndex(
    pubKeys: readonly string[],
    hiddenPubKeys?: readonly string[],
    prebuiltIndex?: ReadonlyMap<string, number>
  ): void {
    const hidden = new Set<string>();
    if (hiddenPubKeys) {
      for (let i = 0; i < hiddenPubKeys.length; i++) {
        hidden.add(hiddenPubKeys[i].toLowerCase());
      }
    }
    if (prebuiltIndex) {
      this.hiddenPubKeys = hidden;
      this.pubKeyToIndex = prebuiltIndex;
      this.queue.length = 0;
      return;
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
    this.activeRelays = this.options?.relays
      ? [...this.options.relays]
      : settingsStore.getActiveRelays();
    this.activeP2PEnabled = this.options?.enableP2P ?? settingsStore.getState().enableP2P;
    const relays = useRelays ? [...this.activeRelays] : [];

    // Graph-aware pre-parse + pre-verification filters: drop out-of-graph relay frames
    // before JSON.parse, and confirm exact parsed tags before hashing or Schnorr verification;
    // accepted events still undergo full freestanding WASM signature verification in NostrRuntime.
    const runtime = new NostrRuntime({
      relays,
      websocketImplementation: this.options?.websocketImplementation,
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

    // Start P2P nostr-pubsub mesh (FIPS/WebRTC) in background alongside relays when enabled
    if (this.activeP2PEnabled) {
      void this.startP2P(runtime, gen);
    }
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

    // Live kind 3 (follow list) & kind 10000 (mute list): insert into the social graph
    if (ev.kind === 3 || ev.kind === 10000) {
      if (senderIdx >= 0 && typeof ev.created_at === "number" && Array.isArray(ev.tags)) {
        this.callbacks.onListEvent?.({
          kind: ev.kind,
          pubkey: sender,
          created_at: ev.created_at,
          tags: ev.tags.filter(Array.isArray).map((t) => [...t]),
        });
      }
    }

    const category = classifyEventCategory(ev.kind);
    const irisUrl = buildIrisEventUrl(ev);
    const basePreview = extractEventPreview(ev);
    const isRenderablePost =
      ev.kind === 1 ||
      ev.kind === 1111 ||
      ev.kind === 20 ||
      ev.kind === 21 ||
      ev.kind === 22 ||
      ev.kind === 30023 ||
      ev.kind === 30402;
    let targetEventId: string | undefined;
    let targetAuthorPubKey: string | undefined;
    if (ev.kind === 6 || ev.kind === 7 || ev.kind === 16 || ev.kind === 9735) {
      const tags = Array.isArray(ev.tags) ? ev.tags : [];
      for (let i = 0; i < tags.length; i++) {
        const t = tags[i];
        if (!Array.isArray(t) || typeof t[1] !== "string" || !HEX_64.test(t[1])) continue;
        if (t[0] === "e" && (t[3] !== "mention" || !targetEventId)) {
          targetEventId = t[1].toLowerCase();
        } else if (t[0] === "p") {
          targetAuthorPubKey = t[1].toLowerCase();
        }
      }
    } else if (isRenderablePost && typeof ev.id === "string" && HEX_64.test(ev.id)) {
      targetEventId = ev.id.toLowerCase();
    }
    const preview: LiveEventPreview = {
      ...basePreview,
      ...(irisUrl ? { irisUrl } : {}),
      ...(targetEventId ? { eventId: targetEventId } : {}),
      ...(targetAuthorPubKey ? { targetPubKey: targetAuthorPubKey } : {}),
      ...(isRenderablePost
        ? {
            event: {
              ...ev,
              tags: Array.isArray(ev.tags) ? ev.tags.map((t) => [...t]) : [],
            },
          }
        : {}),
    };
    const fromP2P = !source.startsWith("ws://") && !source.startsWith("wss://");

    const visibleTargets: number[] = [];
    for (let i = 0; i < mentions.length && visibleTargets.length < MAX_TARGETS_PER_EVENT; i++) {
      if (this.hiddenPubKeys.has(mentions[i])) continue;
      const idx = map.get(mentions[i]);
      if (idx !== undefined && idx !== senderIdx) {
        visibleTargets.push(idx);
      }
    }

    // Require the actual verified author/zapper to be an in-graph, non-overmuted user.
    // Never attribute an out-of-graph spammer's `#p`-tagged note to a tagged victim.
    if (senderIdx < 0) return;

    if (visibleTargets.length > 0) {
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
    } else {
      // Author has no #p recipient in the graph -> twinkle their star
      this.totalMatched++;
      if (fromP2P) this.p2pMatched++;
      this.enqueue({ type: "twinkle", nodeIdx: senderIdx, category, fromP2P, preview });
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
    const relayStates: Record<string, RelayConnectionState> = {};
    const useRelays = this.mode === "live" || this.mode === "all";
    for (let i = 0; i < relayStats.length; i++) {
      const r = relayStats[i];
      const normUrl = normalizeRelayUrl(r.url) ?? r.url.replace(/\/+$/, "");
      if (r.connected) {
        connectedRelays++;
        relayStates[normUrl] = "connected";
      } else {
        relayStates[normUrl] = useRelays ? "connecting" : "disconnected";
      }
    }
    publishLiveNetworkStatus({
      active: this.mode !== "off",
      p2pEnabled: this.activeP2PEnabled,
      peerCount: this.p2pPeerCount,
      relayStates,
    });
    this.callbacks.onStats?.({
      mode: this.mode,
      connectedRelays,
      totalRelays: useRelays ? this.activeRelays.length : 0,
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
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    publishLiveNetworkStatus({
      active: false,
      p2pEnabled: settingsStore.getState().enableP2P,
      peerCount: 0,
      relayStates: {},
    });
    void this.teardown();
  }
}
