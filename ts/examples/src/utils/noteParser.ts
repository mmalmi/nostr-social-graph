import * as nip19 from "nostr-tools/nip19";
import { isValidBlurhash, parseImetaDim } from "./blurhash";

export type NoteSegment =
  | { type: "text"; text: string }
  | { type: "mention"; pubkey: string; bech32: string }
  | { type: "event-ref"; bech32: string; irisUrl: string; label: string }
  | { type: "link"; url: string; label: string }
  | { type: "hashtag"; tag: string }
  | { type: "custom-emoji"; shortcode: string; url: string };

export interface NoteMediaMetadata {
  blurhash?: string;
  width?: number;
  height?: number;
  alt?: string;
}

export type NoteMedia = NoteMediaMetadata &
  ({ kind: "image"; url: string } | { kind: "video"; url: string });

export interface ParsedNoteContent {
  segments: NoteSegment[];
  media: NoteMedia[];
}

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);

const TOKEN_RE =
  /(nostr:(?:npub1[a-z0-9]{58}|nprofile1[a-z0-9]+|note1[a-z0-9]{58}|nevent1[a-z0-9]+|naddr1[a-z0-9]+))|(https?:\/\/[^\s<>'"]+)|((?:^|[\s(])#[a-zA-Z0-9_\u0080-\uFFFF]+)/gi;

function trimUrlTrailingPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === ")" && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === "]" && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, trailing };
}

function urlExtension(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const seg = parsed.pathname.split("/").pop() || "";
    const dot = seg.lastIndexOf(".");
    if (dot < 0) return "";
    return seg.slice(dot + 1).toLowerCase();
  } catch {
    return "";
  }
}

function formatLinkLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = `${parsed.pathname}${parsed.search}`.replace(/\/+$/, "");
    const full = path ? `${host}${path}` : host;
    return full.length > 42 ? `${full.slice(0, 41)}…` : full;
  } catch {
    return rawUrl.length > 42 ? `${rawUrl.slice(0, 41)}…` : rawUrl;
  }
}

function decodeMentionPubkey(bech32: string): string | null {
  try {
    const decoded = nip19.decode(bech32);
    if (decoded.type === "npub" && typeof decoded.data === "string") {
      return decoded.data.toLowerCase();
    }
    if (decoded.type === "nprofile" && typeof decoded.data?.pubkey === "string") {
      return decoded.data.pubkey.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

function shortenBech32(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

const CUSTOM_EMOJI_SHORTCODE_RE = /^[a-zA-Z0-9_-]{1,50}$/;
const CUSTOM_EMOJI_INLINE_RE = /:([a-zA-Z0-9_-]{1,50}):/g;

function safeExternalHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function extractCustomEmojiMap(tags?: readonly string[][]): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(tags)) return map;
  for (const tag of tags) {
    if (tag[0] !== "emoji" || typeof tag[1] !== "string" || typeof tag[2] !== "string") continue;
    const shortcode = tag[1];
    if (!CUSTOM_EMOJI_SHORTCODE_RE.test(shortcode) || map.has(shortcode)) continue;
    const url = safeExternalHttpUrl(tag[2]);
    if (url) map.set(shortcode, url);
  }
  return map;
}

export type ReactionDisplay =
  | { kind: "default-like" }
  | { kind: "custom-emoji"; shortcode: string; url: string }
  | { kind: "text"; text: string };

/**
 * Resolve a kind 7 reaction's display representation (matching iris-social):
 * - empty or `"+"` -> default heart like
 * - `:shortcode:` backed by a NIP-30 `["emoji", shortcode, url]` tag -> custom emoji image
 * - any other emoji or short reaction string -> actual reaction text
 */
export function extractReactionDisplay(
  content: string,
  tags?: readonly string[][]
): ReactionDisplay {
  const trimmed = typeof content === "string" ? content.trim() : "";
  if (!trimmed || trimmed === "+") {
    return { kind: "default-like" };
  }
  const match = /^:([a-zA-Z0-9_-]{1,50}):$/.exec(trimmed);
  if (match) {
    const shortcode = match[1];
    const url = extractCustomEmojiMap(tags).get(shortcode);
    if (url) {
      return { kind: "custom-emoji", shortcode, url };
    }
  }
  return { kind: "text", text: trimmed };
}

export function parseNoteContent(
  content: string,
  tags?: readonly string[][]
): ParsedNoteContent {
  const segments: NoteSegment[] = [];
  const media: NoteMedia[] = [];
  const seenMedia = new Set<string>();
  const customEmojis = extractCustomEmojiMap(tags);

  const pushRawText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };

  const pushText = (text: string) => {
    if (!text) return;
    if (customEmojis.size === 0 || !text.includes(":")) {
      pushRawText(text);
      return;
    }
    let lastIdx = 0;
    CUSTOM_EMOJI_INLINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CUSTOM_EMOJI_INLINE_RE.exec(text)) !== null) {
      const shortcode = m[1];
      const url = customEmojis.get(shortcode);
      if (!url) continue;
      if (m.index > lastIdx) {
        pushRawText(text.slice(lastIdx, m.index));
      }
      segments.push({ type: "custom-emoji", shortcode, url });
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < text.length) {
      pushRawText(text.slice(lastIdx));
    }
  };

  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(content)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (start > cursor) {
      pushText(content.slice(cursor, start));
    }
    cursor = start + raw.length;

    if (match[1]) {
      const bech32 = match[1].slice("nostr:".length);
      const lower = bech32.toLowerCase();
      if (lower.startsWith("npub1") || lower.startsWith("nprofile1")) {
        const pk = decodeMentionPubkey(bech32);
        if (pk) {
          segments.push({ type: "mention", pubkey: pk, bech32 });
        } else {
          pushText(raw);
        }
      } else {
        let normalized = bech32;
        if (lower.startsWith("nevent1")) {
          try {
            const decoded = nip19.decode(bech32);
            if (decoded.type === "nevent" && decoded.data?.id && HEX_64.test(decoded.data.id)) {
              normalized = nip19.noteEncode(decoded.data.id.toLowerCase());
            }
          } catch {
            // preserve original if invalid
          }
        }
        segments.push({
          type: "event-ref",
          bech32: normalized,
          irisUrl: `https://social.iris.to/${normalized}`,
          label: shortenBech32(normalized),
        });
      }
    } else if (match[2]) {
      const { url, trailing } = trimUrlTrailingPunctuation(match[2]);
      const ext = urlExtension(url);
      if (IMAGE_EXTS.has(ext) && media.length < 4) {
        if (!seenMedia.has(url)) {
          seenMedia.add(url);
          media.push({ kind: "image", url });
        }
        pushText(trailing);
      } else if (VIDEO_EXTS.has(ext) && media.length < 4) {
        if (!seenMedia.has(url)) {
          seenMedia.add(url);
          media.push({ kind: "video", url });
        }
        pushText(trailing);
      } else {
        segments.push({ type: "link", url, label: formatLinkLabel(url) });
        pushText(trailing);
      }
    } else if (match[3]) {
      const hashIdx = match[3].indexOf("#");
      if (hashIdx > 0) {
        pushText(match[3].slice(0, hashIdx));
      }
      const tag = match[3].slice(hashIdx + 1);
      segments.push({ type: "hashtag", tag });
    }
  }

  if (cursor < content.length) {
    pushText(content.slice(cursor));
  }

  // Collapse excess blank lines left behind when media URLs were lifted out of text
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === "text") {
      seg.text = seg.text.replace(/\n{3,}/g, "\n\n");
    }
  }
  while (segments.length > 0 && segments[0].type === "text" && !segments[0].text.trim()) {
    segments.shift();
  }
  while (segments.length > 0) {
    const last = segments[segments.length - 1];
    if (last.type === "text" && !last.text.trim()) {
      segments.pop();
    } else {
      break;
    }
  }
  if (segments.length > 0 && segments[0].type === "text") {
    segments[0].text = segments[0].text.replace(/^\s+/, "");
  }
  if (segments.length > 0) {
    const last = segments[segments.length - 1];
    if (last.type === "text") {
      last.text = last.text.replace(/\s+$/, "");
    }
  }

  return { segments, media };
}

export function isReplyEvent(tags: readonly string[][] | undefined): boolean {
  if (!Array.isArray(tags)) return false;
  for (const tag of tags) {
    if (tag[0] === "e" && tag[1] && tag[3] !== "mention") {
      return true;
    }
  }
  return false;
}

const HEX_64 = /^[0-9a-f]{64}$/i;

/**
 * Extract image/video media URLs + NIP-92 metadata (`blurhash`, `dim`, `alt`) from `imeta` tags
 * (supports both standard multi-field and compact single-field forms).
 */
export function extractImetaMedia(tags: readonly string[][] | undefined): NoteMedia[] {
  if (!Array.isArray(tags)) return [];
  const media: NoteMedia[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (tag[0] !== "imeta") continue;
    let url = "";
    let mime = "";
    let blurhash: string | undefined;
    let width: number | undefined;
    let height: number | undefined;
    let alt: string | undefined;

    const applyField = (key: string, value: string) => {
      if (!value) return;
      if (key === "url") {
        if (!url) url = value;
      } else if (key === "m") {
        if (!mime) mime = value.toLowerCase();
      } else if (key === "blurhash") {
        if (!blurhash && isValidBlurhash(value)) blurhash = value;
      } else if (key === "dim") {
        if (width === undefined) {
          const parsedDim = parseImetaDim(value);
          if (parsedDim) {
            width = parsedDim.width;
            height = parsedDim.height;
          }
        }
      } else if (key === "alt") {
        if (!alt) alt = value;
      }
    };

    const rawFields = tag.slice(1).filter((p: unknown): p is string => typeof p === "string");
    if (rawFields.length === 1) {
      const tokens = rawFields[0].trim().split(/\s+/);
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        applyField(tokens[i].toLowerCase(), tokens[i + 1]);
      }
    } else {
      for (const raw of rawFields) {
        const trimmed = raw.trim();
        const sep = trimmed.search(/\s/);
        if (sep <= 0) continue;
        applyField(trimmed.slice(0, sep).toLowerCase(), trimmed.slice(sep).trim());
      }
    }

    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const ext = urlExtension(url);
    let kind: "image" | "video" | null = null;
    if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) {
      kind = "image";
    } else if (mime.startsWith("video/") || VIDEO_EXTS.has(ext)) {
      kind = "video";
    }
    if (kind) {
      seen.add(url);
      media.push({
        kind,
        url,
        ...(blurhash ? { blurhash } : {}),
        ...(width !== undefined && height !== undefined ? { width, height } : {}),
        ...(alt ? { alt } : {}),
      });
      if (media.length >= 4) break;
    }
  }
  return media;
}

export function mergeNoteMedia(primary: NoteMedia[], extra: NoteMedia[]): NoteMedia[] {
  if (extra.length === 0) return primary;
  if (primary.length === 0) return extra.slice(0, 4);
  const extraByUrl = new Map<string, NoteMedia>();
  for (const item of extra) {
    if (!extraByUrl.has(item.url)) extraByUrl.set(item.url, item);
  }
  const seen = new Set<string>();
  const out: NoteMedia[] = primary.map((item) => {
    seen.add(item.url);
    const meta = extraByUrl.get(item.url);
    if (!meta) return item;
    return {
      ...item,
      blurhash: item.blurhash ?? meta.blurhash,
      width: item.width ?? meta.width,
      height: item.height ?? meta.height,
      alt: item.alt ?? meta.alt,
    };
  });
  for (const item of extra) {
    if (out.length >= 4) break;
    if (!seen.has(item.url)) {
      seen.add(item.url);
      out.push(item);
    }
  }
  return out;
}

export function eventHasMedia(event: { content: string; tags?: readonly string[][] }): boolean {
  if (parseNoteContent(event.content).media.length > 0) return true;
  return extractImetaMedia(event.tags).length > 0;
}

/**
 * Extract the target event ID from a kind 6/16 repost or kind 7 reaction's `e` tags.
 * Uses the last valid 64-hex `e` tag per NIP-25 (also matches single-`e` NIP-18 reposts).
 */
export function extractReferencedEventId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let lastId: string | null = null;
  for (const tag of tags) {
    if (tag[0] === "e" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
      lastId = tag[1].toLowerCase();
    }
  }
  return lastId;
}

export interface EmbeddedRepostEvent {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
  sig: string;
}

/**
 * Safely parse an embedded Nostr event JSON payload from a kind 6/16 repost event.
 */
export function extractEmbeddedRepostEvent(event: {
  kind: number;
  content: string;
}): EmbeddedRepostEvent | null {
  if (event.kind !== 6 && event.kind !== 16) return null;
  const raw = event.content?.trim();
  if (!raw || !raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      !HEX_64.test(rec.id) ||
      typeof rec.pubkey !== "string" ||
      !HEX_64.test(rec.pubkey) ||
      typeof rec.kind !== "number" ||
      typeof rec.created_at !== "number" ||
      typeof rec.content !== "string" ||
      !Array.isArray(rec.tags)
    ) {
      return null;
    }
    const tags: string[][] = [];
    for (const t of rec.tags) {
      if (Array.isArray(t)) {
        tags.push(t.map((v) => String(v)));
      }
    }
    return {
      id: rec.id.toLowerCase(),
      pubkey: rec.pubkey.toLowerCase(),
      kind: rec.kind,
      created_at: rec.created_at,
      content: rec.content,
      tags,
      sig: typeof rec.sig === "string" ? rec.sig : "",
    };
  } catch {
    return null;
  }
}

export function formatRelativeNoteTime(
  createdAtSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const diff = Math.max(0, nowSec - createdAtSec);
  if (diff < 45) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d`;
  try {
    const d = new Date(createdAtSec * 1000);
    const sameYear = d.getFullYear() === new Date(nowSec * 1000).getFullYear();
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
  } catch {
    return "";
  }
}

export function buildIrisNoteUrl(event: { id: string; pubkey?: string; kind?: number }): string {
  try {
    return `https://social.iris.to/${nip19.noteEncode(event.id.trim().toLowerCase())}`;
  } catch {
    return `https://social.iris.to/${event.id}`;
  }
}

/**
 * Resolve the direct parent event ID of a NIP-10 / NIP-22 reply event.
 * Prefers explicit `"reply"` marker, falls back to `"root"` marker, then last non-mention `e` tag.
 */
export function getDirectReplyTargetId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let replyMarked: string | null = null;
  let rootMarked: string | null = null;
  let lastPositional: string | null = null;
  for (const tag of tags) {
    if (tag[0] !== "e" || typeof tag[1] !== "string" || !HEX_64.test(tag[1])) continue;
    const marker = tag[3];
    if (marker === "mention") continue;
    const id = tag[1].toLowerCase();
    if (marker === "reply") {
      replyMarked = id;
    } else if (marker === "root") {
      rootMarked = id;
    } else {
      lastPositional = id;
    }
  }
  return replyMarked ?? rootMarked ?? lastPositional;
}

/**
 * Extract the NIP-10 root event ID of a note (if it is already part of a thread).
 */
export function getThreadRootEventId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let firstPositional: string | null = null;
  for (const tag of tags) {
    if (tag[0] !== "e" || typeof tag[1] !== "string" || !HEX_64.test(tag[1])) continue;
    if (tag[3] === "mention") continue;
    const id = tag[1].toLowerCase();
    if (tag[3] === "root") return id;
    if (firstPositional === null) firstPositional = id;
  }
  return firstPositional;
}

/**
 * Parse satoshi amount from a BOLT11 Lightning invoice string (used in NIP-57 kind 9735 zap receipts).
 */
export function parseBolt11Sats(bolt11: string): number {
  const match = /^ln(?:bc|tb|bcrt)(\d+)([munp])?/i.exec(bolt11.trim());
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const unit = match[2]?.toLowerCase();
  if (!unit) return Math.round(amount * 100_000_000);
  if (unit === "m") return Math.round(amount * 100_000);
  if (unit === "u") return Math.round(amount * 100);
  if (unit === "n") return Math.round(amount * 0.1);
  if (unit === "p") return Math.round(amount * 0.0001);
  return 0;
}

const compactStatInt = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 0,
});
const compactStatDec = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatCompactStat(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return (safe >= 1000 ? compactStatDec : compactStatInt).format(safe);
}

export interface EngagementNostrEvent {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
  sig: string;
}

export interface NoteEngagementSummary {
  replyCount: number;
  repostCount: number;
  reactionCount: number;
  zapCount: number;
  zapSats: number;
  viewerReacted: boolean;
  viewerReactionContent?: string;
  viewerReactionShortcode?: string;
  viewerReactionEmojiUrl?: string;
  viewerReposted: boolean;
  viewerZapped: boolean;
  replyEvents: EngagementNostrEvent[];
  reactionAuthors: string[];
  repostAuthors: string[];
  zapReceiptIds: string[];
}

export const EMPTY_NOTE_ENGAGEMENT: NoteEngagementSummary = {
  replyCount: 0,
  repostCount: 0,
  reactionCount: 0,
  zapCount: 0,
  zapSats: 0,
  viewerReacted: false,
  viewerReposted: false,
  viewerZapped: false,
  replyEvents: [],
  reactionAuthors: [],
  repostAuthors: [],
  zapReceiptIds: [],
};

function extractZapSenderPubkey(ev: Pick<EngagementNostrEvent, "tags">): string | null {
  let desc: string | null = null;
  for (const tag of ev.tags) {
    if (tag[0] === "P" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
      return tag[1].toLowerCase();
    }
    if (tag[0] === "description" && typeof tag[1] === "string" && tag[1].length < 16_000) {
      desc = tag[1];
    }
  }
  if (desc) {
    try {
      const parsed = JSON.parse(desc) as { pubkey?: unknown };
      if (typeof parsed.pubkey === "string" && HEX_64.test(parsed.pubkey)) {
        return parsed.pubkey.toLowerCase();
      }
    } catch {
      // ignore malformed zap description
    }
  }
  return null;
}

/**
 * Extract the human actor pubkey for an engagement event (for kind 9735 zap receipts,
 * uses the zap sender pubkey rather than the LNURL provider pubkey).
 */
export function extractEngagementActorPubkey(
  ev: Pick<EngagementNostrEvent, "kind" | "pubkey" | "tags">
): string | null {
  if (ev.kind === 9735) {
    return extractZapSenderPubkey(ev);
  }
  const author = ev.pubkey?.trim().toLowerCase();
  return author && HEX_64.test(author) ? author : null;
}

/**
 * Summarize raw Nostr interaction events (kinds 1, 6, 7, 16, 1111, 9735) into per-note
 * engagement counts & reply lists, matching iris-social's deduplication rules.
 * When `isAuthorAllowed` is provided, excludes events from actors outside the allowed set
 * (always keeping the signed-in `viewerPubkey` so local actions remain visible).
 */
export function summarizeNoteEngagements(
  targetNoteIds: readonly string[],
  events: readonly EngagementNostrEvent[],
  viewerPubkey?: string | null,
  isAuthorAllowed?: ((pubKey: string) => boolean) | null
): Map<string, NoteEngagementSummary> {
  const wanted = new Set(
    targetNoteIds.map((id) => id.trim().toLowerCase()).filter((id) => HEX_64.test(id))
  );
  const viewer = viewerPubkey?.trim().toLowerCase() || null;

  type Acc = {
    repliesById: Map<string, EngagementNostrEvent>;
    reactionsByAuthor: Map<string, EngagementNostrEvent>;
    repostAuthors: Set<string>;
    zapsByKey: Map<string, { sats: number; sender: string | null }>;
  };

  const accByNote = new Map<string, Acc>();
  for (const id of wanted) {
    accByNote.set(id, {
      repliesById: new Map(),
      reactionsByAuthor: new Map(),
      repostAuthors: new Set(),
      zapsByKey: new Map(),
    });
  }

  const allowsActor = (actor: string | null): boolean => {
    if (!isAuthorAllowed) return true;
    if (!actor) return false;
    if (viewer && actor === viewer) return true;
    return isAuthorAllowed(actor);
  };

  for (const ev of events) {
    const eid = ev.id?.toLowerCase();
    const author = ev.pubkey?.toLowerCase();
    if (!eid || !author) continue;

    if (ev.kind === 1 || ev.kind === 1111) {
      if (!allowsActor(author)) continue;
      const parentId = getDirectReplyTargetId(ev.tags);
      if (!parentId) continue;
      const acc = accByNote.get(parentId);
      if (acc && !acc.repliesById.has(eid)) {
        acc.repliesById.set(eid, ev);
      }
    } else if (ev.kind === 7) {
      if (!allowsActor(author)) continue;
      if (ev.content.trim() === "-") continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (!acc) continue;
      const prev = acc.reactionsByAuthor.get(author);
      if (
        !prev ||
        ev.created_at > prev.created_at ||
        (ev.created_at === prev.created_at && eid.localeCompare(prev.id.toLowerCase()) < 0)
      ) {
        acc.reactionsByAuthor.set(author, ev);
      }
    } else if (ev.kind === 6 || ev.kind === 16) {
      if (!allowsActor(author)) continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (acc) acc.repostAuthors.add(author);
    } else if (ev.kind === 9735) {
      const sender = extractZapSenderPubkey(ev);
      if (!allowsActor(sender)) continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (!acc) continue;
      const bolt11 = ev.tags.find((t) => t[0] === "bolt11" && typeof t[1] === "string")?.[1] ?? "";
      const sats = bolt11 ? parseBolt11Sats(bolt11) : 0;
      const key = bolt11 ? bolt11.toLowerCase() : eid;
      if (!acc.zapsByKey.has(key)) {
        acc.zapsByKey.set(key, { sats, sender });
      }
    }
  }

  const out = new Map<string, NoteEngagementSummary>();
  for (const [noteId, acc] of accByNote) {
    const replyEvents = Array.from(acc.repliesById.values()).sort((a, b) =>
      b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
    );
    const reactionAuthors = Array.from(acc.reactionsByAuthor.keys());
    const repostAuthors = Array.from(acc.repostAuthors);
    const viewerReaction = viewer ? acc.reactionsByAuthor.get(viewer) : undefined;
    const viewerDisplay = viewerReaction
      ? extractReactionDisplay(viewerReaction.content, viewerReaction.tags)
      : null;
    const viewerReactionContent =
      viewerDisplay?.kind === "text"
        ? viewerDisplay.text
        : viewerDisplay?.kind === "custom-emoji"
          ? `:${viewerDisplay.shortcode}:`
          : undefined;
    const viewerReactionShortcode =
      viewerDisplay?.kind === "custom-emoji" ? viewerDisplay.shortcode : undefined;
    const viewerReactionEmojiUrl =
      viewerDisplay?.kind === "custom-emoji" ? viewerDisplay.url : undefined;

    let zapSats = 0;
    let viewerZapped = false;
    const zapReceiptIds: string[] = [];
    for (const [key, z] of acc.zapsByKey) {
      zapReceiptIds.push(key);
      zapSats += z.sats;
      if (viewer && z.sender === viewer) viewerZapped = true;
    }

    out.set(noteId, {
      replyCount: replyEvents.length,
      repostCount: repostAuthors.length,
      reactionCount: reactionAuthors.length,
      zapCount: zapReceiptIds.length,
      zapSats,
      viewerReacted: Boolean(viewerReaction),
      ...(viewerReactionContent ? { viewerReactionContent } : {}),
      ...(viewerReactionShortcode ? { viewerReactionShortcode } : {}),
      ...(viewerReactionEmojiUrl ? { viewerReactionEmojiUrl } : {}),
      viewerReposted: Boolean(viewer && acc.repostAuthors.has(viewer)),
      viewerZapped,
      replyEvents,
      reactionAuthors,
      repostAuthors,
      zapReceiptIds,
    });
  }

  return out;
}

export function mergeNoteEngagement(
  base: NoteEngagementSummary | undefined,
  incoming: NoteEngagementSummary
): NoteEngagementSummary {
  if (!base) return incoming;
  const replyById = new Map<string, EngagementNostrEvent>();
  for (const ev of base.replyEvents) replyById.set(ev.id.toLowerCase(), ev);
  for (const ev of incoming.replyEvents) replyById.set(ev.id.toLowerCase(), ev);
  const replyEvents = Array.from(replyById.values()).sort((a, b) =>
    b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
  );
  const reactionAuthors = Array.from(
    new Set([...base.reactionAuthors, ...incoming.reactionAuthors])
  );
  const repostAuthors = Array.from(new Set([...base.repostAuthors, ...incoming.repostAuthors]));
  const zapReceiptIds = Array.from(new Set([...base.zapReceiptIds, ...incoming.zapReceiptIds]));
  const viewerReactionContent = incoming.viewerReactionContent ?? base.viewerReactionContent;
  const viewerReactionShortcode = incoming.viewerReactionContent
    ? incoming.viewerReactionShortcode
    : base.viewerReactionShortcode;
  const viewerReactionEmojiUrl = incoming.viewerReactionContent
    ? incoming.viewerReactionEmojiUrl
    : base.viewerReactionEmojiUrl;

  return {
    replyCount: Math.max(replyEvents.length, base.replyCount, incoming.replyCount),
    repostCount: Math.max(repostAuthors.length, base.repostCount, incoming.repostCount),
    reactionCount: Math.max(reactionAuthors.length, base.reactionCount, incoming.reactionCount),
    zapCount: Math.max(zapReceiptIds.length, base.zapCount, incoming.zapCount),
    zapSats: Math.max(base.zapSats, incoming.zapSats),
    viewerReacted: base.viewerReacted || incoming.viewerReacted,
    ...(viewerReactionContent ? { viewerReactionContent } : {}),
    ...(viewerReactionShortcode ? { viewerReactionShortcode } : {}),
    ...(viewerReactionEmojiUrl ? { viewerReactionEmojiUrl } : {}),
    viewerReposted: base.viewerReposted || incoming.viewerReposted,
    viewerZapped: base.viewerZapped || incoming.viewerZapped,
    replyEvents,
    reactionAuthors,
    repostAuthors,
    zapReceiptIds,
  };
}

export interface UnsignedNoteDraft {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export function buildReactionEventDraft(
  target: { id: string; pubkey: string; kind: number },
  content = "+",
  createdAt = Math.floor(Date.now() / 1000),
  emojiTag?: string[]
): UnsignedNoteDraft {
  const tags: string[][] = [
    ["e", target.id.toLowerCase()],
    ["p", target.pubkey.toLowerCase()],
    ["k", String(target.kind)],
  ];
  if (emojiTag && emojiTag[0] === "emoji" && emojiTag[1] && emojiTag[2]) {
    tags.push([...emojiTag]);
  }
  return {
    kind: 7,
    created_at: createdAt,
    tags,
    content: content.trim() || "+",
  };
}

export function buildRepostEventDraft(
  target: EngagementNostrEvent,
  createdAt = Math.floor(Date.now() / 1000)
): UnsignedNoteDraft {
  const isTextNote = target.kind === 1;
  const tags: string[][] = [
    ["e", target.id.toLowerCase()],
    ["p", target.pubkey.toLowerCase()],
  ];
  if (!isTextNote) {
    tags.push(["k", String(target.kind)]);
  }
  return {
    kind: isTextNote ? 6 : 16,
    created_at: createdAt,
    tags,
    content: JSON.stringify(target),
  };
}

export function buildReplyEventDraft(
  target: { id: string; pubkey: string; tags?: readonly string[][] },
  content: string,
  viewerPubkey?: string | null,
  createdAt = Math.floor(Date.now() / 1000)
): UnsignedNoteDraft {
  const targetId = target.id.toLowerCase();
  const targetAuthor = target.pubkey.toLowerCase();
  const viewer = viewerPubkey?.trim().toLowerCase() || null;
  const rootId = getThreadRootEventId(target.tags);

  const tags: string[][] = [];
  if (rootId && rootId !== targetId) {
    tags.push(["e", rootId, "", "root"]);
    tags.push(["e", targetId, "", "reply"]);
  } else {
    tags.push(["e", targetId, "", "root"]);
  }

  const pSet = new Set<string>([targetAuthor]);
  if (Array.isArray(target.tags)) {
    for (const tag of target.tags) {
      if (tag[0] === "p" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
        const pk = tag[1].toLowerCase();
        if (pk !== viewer) pSet.add(pk);
      }
    }
  }
  for (const pk of pSet) {
    tags.push(["p", pk]);
  }

  return {
    kind: 1,
    created_at: createdAt,
    tags,
    content: content.trim(),
  };
}

export const PROFILE_INTERACTION_KINDS = [1, 6, 7, 16, 20, 1111, 30023] as const;
const PROFILE_INTERACTION_KIND_SET = new Set<number>(PROFILE_INTERACTION_KINDS);

/**
 * Matches bidirectional interactions between `profilePubKey` and `viewerPubKey`
 * (matching iris-social's "You" profile tab).
 */
export function isProfileInteractionEvent(
  event: { kind: number; pubkey: string; tags?: readonly string[][] },
  profilePubKey: string,
  viewerPubKey: string
): boolean {
  const profile = profilePubKey.trim().toLowerCase();
  const viewer = viewerPubKey.trim().toLowerCase();
  if (!profile || !viewer || profile === viewer) return false;
  if (!PROFILE_INTERACTION_KIND_SET.has(event.kind)) return false;
  const author = event.pubkey?.trim().toLowerCase();
  if (!Array.isArray(event.tags)) return false;
  const targetPk = author === profile ? viewer : author === viewer ? profile : null;
  if (!targetPk) return false;
  for (const tag of event.tags) {
    if (tag[0] === "p" && typeof tag[1] === "string" && tag[1].toLowerCase() === targetPk) {
      return true;
    }
  }
  return false;
}
