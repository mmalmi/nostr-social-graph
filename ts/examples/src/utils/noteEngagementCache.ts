import type { NostrEvent } from "nostr-pubsub";
import {
  EMPTY_NOTE_ENGAGEMENT,
  extractEngagementActorPubkey,
  mergeNoteEngagement,
  summarizeNoteEngagements,
  type NoteEngagementSummary,
} from "./noteParser";
import { graphClient } from "../worker/graphClient";

const MAX_CACHED_TARGETS = 300;
const MAX_CACHED_ENGAGEMENTS = 300;
export const MAX_QUERIED_ENGAGEMENTS = 600;

export interface PostAuthorMeta {
  name?: string;
  nip05?: string;
  picture?: string;
  distance?: number;
  mutualCount?: number;
}

export interface FocusedPostRequest {
  pubKey: string;
  eventId?: string;
  event?: NostrEvent;
  seq: number;
}

export const targetEventCache = new Map<string, NostrEvent>();
export const engagementCache = new Map<string, NoteEngagementSummary>();
export const queriedEngagementIds = new Set<string>();
export const queriedThreadReplyIds = new Set<string>();

const engagementListeners = new Set<() => void>();
let activeEngagementScopeKey = "";

export function getActiveEngagementScopeKey(): string {
  return activeEngagementScopeKey;
}

export function resetEngagementCachesForScope(scopeKey: string): void {
  if (scopeKey === activeEngagementScopeKey) return;
  activeEngagementScopeKey = scopeKey;
  engagementCache.clear();
  queriedEngagementIds.clear();
  queriedThreadReplyIds.clear();
}

export function subscribeEngagementCache(listener: () => void): () => void {
  engagementListeners.add(listener);
  return () => {
    engagementListeners.delete(listener);
  };
}

export function notifyEngagementListeners(): void {
  for (const listener of engagementListeners) listener();
}

export function rememberBoundedId(set: Set<string>, id: string, limit: number): void {
  if (!set.has(id) && set.size >= limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

export function cacheTargetEvent(ev: NostrEvent): void {
  const id = ev.id.toLowerCase();
  if (targetEventCache.has(id)) {
    targetEventCache.delete(id);
  } else if (targetEventCache.size >= MAX_CACHED_TARGETS) {
    const oldest = targetEventCache.keys().next().value;
    if (oldest !== undefined) targetEventCache.delete(oldest);
  }
  targetEventCache.set(id, ev);
}

export function upsertCachedEngagement(noteId: string, incoming: NoteEngagementSummary): void {
  const id = noteId.toLowerCase();
  const prev = engagementCache.get(id);
  const merged = mergeNoteEngagement(prev, incoming);
  if (engagementCache.has(id)) {
    engagementCache.delete(id);
  } else if (engagementCache.size >= MAX_CACHED_ENGAGEMENTS) {
    const oldest = engagementCache.keys().next().value;
    if (oldest !== undefined) engagementCache.delete(oldest);
  }
  engagementCache.set(id, merged);
}

export function getCachedNoteEngagement(noteId: string): NoteEngagementSummary | undefined {
  return engagementCache.get(noteId.toLowerCase());
}

export function updateSharedNoteEngagement(
  noteId: string,
  incoming: NoteEngagementSummary
): NoteEngagementSummary {
  upsertCachedEngagement(noteId, incoming);
  notifyEngagementListeners();
  return engagementCache.get(noteId.toLowerCase()) ?? incoming;
}

export function resolveViewerEngagement(
  raw: NoteEngagementSummary | undefined,
  viewerPubKey: string | null
): NoteEngagementSummary {
  if (!raw) return EMPTY_NOTE_ENGAGEMENT;
  if (!viewerPubKey) return raw;
  const viewerReacted = raw.viewerReacted || raw.reactionAuthors.includes(viewerPubKey);
  const viewerReposted = raw.viewerReposted || raw.repostAuthors.includes(viewerPubKey);
  if (viewerReacted === raw.viewerReacted && viewerReposted === raw.viewerReposted) {
    return raw;
  }
  return { ...raw, viewerReacted, viewerReposted };
}

export async function summarizeSocialGraphEngagements(
  noteIds: readonly string[],
  rawEvents: readonly NostrEvent[],
  viewerPubKey: string | null
): Promise<Map<string, NoteEngagementSummary>> {
  if (rawEvents.length === 0) {
    return summarizeNoteEngagements(noteIds, rawEvents, viewerPubKey, () => false);
  }
  const actors: string[] = [];
  for (const ev of rawEvents) {
    const actor = extractEngagementActorPubkey(ev);
    if (actor) actors.push(actor);
  }
  const allowed = await graphClient.filterSocialGraphPubKeys(actors);
  return summarizeNoteEngagements(noteIds, rawEvents, viewerPubKey, (pk) => allowed.has(pk));
}
