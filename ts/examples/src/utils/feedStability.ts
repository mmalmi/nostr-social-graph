import type { NostrEvent } from "nostr-pubsub";

export interface FeedMergeResult {
  /** Stable list of displayed events — never inserts above the viewport when frozen or paginating older. */
  events: NostrEvent[];
  /** Newly arrived events that would have inserted at or above the current reading position. */
  deferredNewer: NostrEvent[];
  /** True when `events` actually changed (lets callers skip redundant React state updates). */
  changed: boolean;
}

function compareFeedOrderDesc(a: NostrEvent, b: NostrEvent): number {
  return b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id);
}

/**
 * Merge incoming Nostr feed events without mutating or shifting items at or above the viewport.
 *
 * - `mode === "older"`: pagination below the reader. Only appends events whose timestamp is at or
 *   below the current tail (`existing[existing.length - 1]`), never splicing late newer events
 *   into the middle or top of the rendered feed.
 * - `viewportFrozen === true` (reader has painted cards and scrolled past top, or live trickle
 *   arrives after initial render): keeps `existing` completely stable and queues genuinely newer
 *   events into `deferredNewer` so the UI can show a non-shifting "N new posts" pill.
 * - Otherwise (`mode === "initial"` before freeze): sorts and deduplicates cleanly for initial paint.
 */
export function mergeFeedEventsWithoutViewportShift(params: {
  existing: readonly NostrEvent[];
  incoming: readonly NostrEvent[];
  existingDeferred?: readonly NostrEvent[];
  mode: "initial" | "older" | "live";
  viewportFrozen: boolean;
}): FeedMergeResult {
  const { existing, incoming, existingDeferred = [], mode, viewportFrozen } = params;
  if (incoming.length === 0) {
    return {
      events: existing as NostrEvent[],
      deferredNewer: existingDeferred as NostrEvent[],
      changed: false,
    };
  }

  const seenIds = new Set<string>();
  for (const ev of existing) seenIds.add(ev.id.toLowerCase());

  const deferredById = new Map<string, NostrEvent>();
  for (const ev of existingDeferred) {
    const id = ev.id.toLowerCase();
    if (!seenIds.has(id)) deferredById.set(id, ev);
  }

  // Fresh empty list or unfrozen initial render: sort cleanly
  if (existing.length === 0 || (mode === "initial" && !viewportFrozen)) {
    const byId = new Map<string, NostrEvent>();
    for (const ev of existing) byId.set(ev.id.toLowerCase(), ev);
    let added = false;
    for (const ev of incoming) {
      const id = ev.id.toLowerCase();
      if (!byId.has(id)) added = true;
      byId.set(id, ev);
      deferredById.delete(id);
    }
    if (!added && deferredById.size === existingDeferred.length) {
      return {
        events: existing as NostrEvent[],
        deferredNewer: existingDeferred as NostrEvent[],
        changed: false,
      };
    }
    return {
      events: Array.from(byId.values()).sort(compareFeedOrderDesc),
      deferredNewer: Array.from(deferredById.values()).sort(compareFeedOrderDesc),
      changed: true,
    };
  }

  const tailTs = existing[existing.length - 1]!.created_at;
  const toAppend: NostrEvent[] = [];
  let deferredChanged = false;

  for (const ev of incoming) {
    const id = ev.id.toLowerCase();
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    if (ev.created_at <= tailTs) {
      toAppend.push(ev);
      if (deferredById.delete(id)) deferredChanged = true;
    } else if (viewportFrozen || mode === "older" || mode === "live") {
      // Never splice at or above the viewport — hold for user-triggered flush
      if (!deferredById.has(id)) deferredChanged = true;
      deferredById.set(id, ev);
    }
  }

  if (toAppend.length === 0 && !deferredChanged) {
    return {
      events: existing as NostrEvent[],
      deferredNewer: existingDeferred as NostrEvent[],
      changed: false,
    };
  }

  const nextEvents =
    toAppend.length > 0
      ? [...existing, ...toAppend.sort(compareFeedOrderDesc)]
      : (existing as NostrEvent[]);
  const nextDeferred = Array.from(deferredById.values()).sort(compareFeedOrderDesc);

  return {
    events: nextEvents,
    deferredNewer: nextDeferred,
    changed: toAppend.length > 0 || deferredChanged,
  };
}

/**
 * Group rendered feed items into stable fixed-size pages while preserving previously
 * measured page boundaries when new items are prepended above existing pages
 * (mirrors iris-social's `ProfileFeed` page grouping).
 */
export function groupStableFeedPages<T extends { key: string }>(
  items: readonly T[],
  pageSize: number,
  previousFullPageStarts: ReadonlySet<string>
): { pages: T[][]; nextFullPageStarts: Set<string> } {
  const safeSize = Math.max(1, pageSize);
  const pages: T[][] = [];
  let page: T[] = [];
  for (const item of items) {
    if (page.length === safeSize || (page.length > 0 && previousFullPageStarts.has(item.key))) {
      pages.push(page);
      page = [];
    }
    page.push(item);
  }
  if (page.length > 0) pages.push(page);

  const nextFullPageStarts = new Set<string>();
  for (const group of pages) {
    if (group.length === safeSize && group[0]) {
      nextFullPageStarts.add(group[0].key);
    }
  }
  return { pages, nextFullPageStarts };
}

/**
 * Compute a deterministic CSS aspect ratio string for inline feed media containers
 * so images never shift layout from 0px height when loaded.
 */
export function resolveStableMediaAspectRatio(params: {
  width?: number;
  height?: number;
  isGrid: boolean;
}): string {
  if (params.isGrid) return "1 / 1";
  const { width, height } = params;
  if (width && height && width > 0 && height > 0) {
    const clamped = Math.max(0.75, Math.min(2.2, width / height));
    return `${Number(clamped.toFixed(4))}`;
  }
  return "16 / 10";
}
