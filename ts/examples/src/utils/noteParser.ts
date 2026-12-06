import * as nip19 from "nostr-tools/nip19";

export type NoteSegment =
  | { type: "text"; text: string }
  | { type: "mention"; pubkey: string; bech32: string }
  | { type: "event-ref"; bech32: string; irisUrl: string; label: string }
  | { type: "link"; url: string; label: string }
  | { type: "hashtag"; tag: string };

export type NoteMedia =
  | { kind: "image"; url: string }
  | { kind: "video"; url: string };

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

export function parseNoteContent(content: string): ParsedNoteContent {
  const segments: NoteSegment[] = [];
  const media: NoteMedia[] = [];
  const seenMedia = new Set<string>();

  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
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
        segments.push({
          type: "event-ref",
          bech32,
          irisUrl: `https://social.iris.to/${bech32}`,
          label: shortenBech32(bech32),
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
  while (
    segments.length > 0 &&
    segments[segments.length - 1].type === "text" &&
    !segments[segments.length - 1].text.trim()
  ) {
    segments.pop();
  }
  if (segments.length > 0 && segments[0].type === "text") {
    segments[0].text = segments[0].text.replace(/^\s+/, "");
  }
  if (segments.length > 0 && segments[segments.length - 1].type === "text") {
    segments[segments.length - 1].text = segments[segments.length - 1].text.replace(/\s+$/, "");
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
 * Extract image/video media URLs from NIP-92 `imeta` tags (used by kind 20/21/22 and media notes).
 */
export function extractImetaMedia(tags: readonly string[][] | undefined): NoteMedia[] {
  if (!Array.isArray(tags)) return [];
  const media: NoteMedia[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (tag[0] !== "imeta") continue;
    let url = "";
    let mime = "";
    for (let i = 1; i < tag.length; i++) {
      const part = tag[i];
      if (typeof part !== "string") continue;
      if (part.startsWith("url ")) {
        url = part.slice(4).trim();
      } else if (part.startsWith("m ")) {
        mime = part.slice(2).trim().toLowerCase();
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
      media.push({ kind, url });
      if (media.length >= 4) break;
    }
  }
  return media;
}

export function mergeNoteMedia(primary: NoteMedia[], extra: NoteMedia[]): NoteMedia[] {
  if (extra.length === 0) return primary;
  if (primary.length === 0) return extra.slice(0, 4);
  const seen = new Set(primary.map((m) => m.url));
  const out = [...primary];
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

export function buildIrisNoteUrl(event: { id: string; pubkey: string; kind: number }): string {
  try {
    const nevent = nip19.neventEncode({
      id: event.id,
      author: event.pubkey,
      kind: event.kind,
    });
    return `https://social.iris.to/${nevent}`;
  } catch {
    return `https://social.iris.to/${event.id}`;
  }
}
