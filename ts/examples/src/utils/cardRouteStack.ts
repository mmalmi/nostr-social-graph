import * as nip19 from "nostr-tools/nip19";
import type { NostrEvent } from "nostr-pubsub";

const HEX_64 = /^[0-9a-f]{64}$/i;

export const MAX_CARD_STACK_SIZE = 6;
const MAX_KNOWN_EVENTS = 300;

export type CardRoute =
  | {
      kind: "profile";
      key: string;
      pubKey: string;
    }
  | {
      kind: "thread";
      key: string;
      eventId: string;
      authorHint?: string;
      relaysHint?: string[];
    };

/**
 * Decode a top-level route segment (`npub1...`, `nprofile1...`, 64-hex pubkey,
 * `note1...`, or `nevent1...`) into a profile or thread card route.
 */
export function decodeCardRoute(param?: string | null): CardRoute | null {
  if (!param) return null;
  const trimmed = param.trim().replace(/^nostr:/i, "");
  if (!trimmed) return null;

  if (HEX_64.test(trimmed)) {
    const pubKey = trimmed.toLowerCase();
    return { kind: "profile", key: `profile:${pubKey}`, pubKey };
  }

  try {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === "npub" && typeof decoded.data === "string") {
      const pubKey = decoded.data.toLowerCase();
      return { kind: "profile", key: `profile:${pubKey}`, pubKey };
    }
    if (decoded.type === "nprofile" && decoded.data?.pubkey && HEX_64.test(decoded.data.pubkey)) {
      const pubKey = decoded.data.pubkey.toLowerCase();
      return { kind: "profile", key: `profile:${pubKey}`, pubKey };
    }
    if (decoded.type === "note" && typeof decoded.data === "string" && HEX_64.test(decoded.data)) {
      const eventId = decoded.data.toLowerCase();
      return { kind: "thread", key: `thread:${eventId}`, eventId };
    }
    if (decoded.type === "nevent" && decoded.data?.id && HEX_64.test(decoded.data.id)) {
      const eventId = decoded.data.id.toLowerCase();
      const authorHint =
        typeof decoded.data.author === "string" && HEX_64.test(decoded.data.author)
          ? decoded.data.author.toLowerCase()
          : undefined;
      const relaysHint = Array.isArray(decoded.data.relays)
        ? decoded.data.relays.filter(
            (r): r is string => typeof r === "string" && /^wss?:\/\//i.test(r.trim())
          )
        : undefined;
      return {
        kind: "thread",
        key: `thread:${eventId}`,
        eventId,
        ...(authorHint ? { authorHint } : {}),
        ...(relaysHint && relaysHint.length > 0 ? { relaysHint } : {}),
      };
    }
  } catch {
    return null;
  }

  return null;
}

export function encodeThreadRoutePath(event: {
  id: string;
  pubkey?: string;
  kind?: number;
}): string {
  const id = event.id.trim().toLowerCase();
  try {
    const nevent = nip19.neventEncode({
      id,
      ...(event.pubkey && HEX_64.test(event.pubkey) ? { author: event.pubkey.toLowerCase() } : {}),
      ...(typeof event.kind === "number" ? { kind: event.kind } : {}),
    });
    return `/${nevent}`;
  } catch {
    try {
      return `/${nip19.noteEncode(id)}`;
    } catch {
      return `/${id}`;
    }
  }
}

export function encodeProfileRoutePath(pubKey: string): string {
  const pk = pubKey.trim().toLowerCase();
  try {
    return `/${nip19.npubEncode(pk)}`;
  } catch {
    return `/${pk}`;
  }
}

/**
 * Maintain a bounded resident LRU view stack (matching iris-social's `appStack.ts`)
 * so recently visited profiles and threads stay mounted and restore scroll position
 * instantaneously when navigating Back or Forward.
 */
export function syncCardRouteStack(
  entries: readonly CardRoute[],
  next: CardRoute,
  maxSize = MAX_CARD_STACK_SIZE
): CardRoute[] {
  const existing = entries.find((entry) => entry.key === next.key);
  const mergedNext: CardRoute =
    existing && existing.kind === "thread" && next.kind === "thread"
      ? {
          ...existing,
          ...next,
          authorHint: next.authorHint ?? existing.authorHint,
          relaysHint: next.relaysHint ?? existing.relaysHint,
        }
      : next;

  const filtered = entries.filter((entry) => entry.key !== next.key);
  filtered.push(mergedNext);
  const safeMax = Math.max(1, maxSize);
  while (filtered.length > safeMax) {
    filtered.shift();
  }
  return filtered;
}

/**
 * Returns true if a click/keydown target lies inside an interactive child control
 * (links, buttons, inputs, media controls, or `[data-note-no-thread-nav]`) and
 * therefore must NOT trigger card-level thread navigation.
 */
export function shouldIgnorePostCardClick(target: EventTarget | null): boolean {
  if (!target || typeof Element === "undefined" || !(target instanceof Element)) {
    return false;
  }
  return Boolean(
    target.closest(
      "a, button, input, textarea, select, summary, video, audio, label, [data-note-no-thread-nav]"
    )
  );
}

export function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return false;
  }
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0);
}

// Bounded in-memory event cache so clicking any post in a profile feed, reply list,
// or live whisper opens its Thread view synchronously without waiting for relays.
const knownEventCache = new Map<string, NostrEvent>();

export function primeKnownEvent(event: NostrEvent | null | undefined): void {
  if (!event || !event.id || !HEX_64.test(event.id)) return;
  const id = event.id.toLowerCase();
  const normalized: NostrEvent = {
    ...event,
    id,
    pubkey: event.pubkey.toLowerCase(),
    tags: Array.isArray(event.tags) ? event.tags.map((t) => [...t]) : [],
  };
  if (knownEventCache.has(id)) {
    knownEventCache.delete(id);
  } else if (knownEventCache.size >= MAX_KNOWN_EVENTS) {
    const oldest = knownEventCache.keys().next().value;
    if (oldest !== undefined) knownEventCache.delete(oldest);
  }
  knownEventCache.set(id, normalized);
}

export function primeKnownEvents(events: readonly NostrEvent[]): void {
  for (const ev of events) primeKnownEvent(ev);
}

export function getKnownEvent(eventId: string): NostrEvent | null {
  const id = eventId.trim().toLowerCase();
  const found = knownEventCache.get(id);
  if (!found) return null;
  // Touch LRU order
  knownEventCache.delete(id);
  knownEventCache.set(id, found);
  return found;
}

export function clearKnownEvents(): void {
  knownEventCache.clear();
}
