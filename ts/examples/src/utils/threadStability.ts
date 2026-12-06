import type { NostrEvent } from "nostr-pubsub";

export interface ThreadViewportAnchorPlan {
  bottomReservePx: number;
  targetOffset: number;
}

const THREAD_ANCHOR_EPSILON_PX = 1;

/**
 * Ported from iris-social's `threadViewportAnchor.ts`.
 * Keep the main thread note at the exact same viewport pixel when late parent
 * context is inserted above it — including at `scrollTop === 0` on short threads,
 * where trailing bottom padding is temporarily reserved so the scroller can reach
 * the compensating offset before the browser paints.
 */
export function planThreadViewportAnchor(options: {
  anchorTopAfter: number;
  anchorTopBefore: number;
  clientHeight: number;
  currentOffset: number;
  scrollHeight: number;
}): ThreadViewportAnchorPlan | null {
  const delta = options.anchorTopAfter - options.anchorTopBefore;
  if (!Number.isFinite(delta) || Math.abs(delta) <= THREAD_ANCHOR_EPSILON_PX) {
    return null;
  }

  const targetOffset = Math.max(0, options.currentOffset + delta);
  return {
    bottomReservePx: Math.max(0, targetOffset + options.clientHeight - options.scrollHeight),
    targetOffset,
  };
}

/**
 * Ported from iris-social's `threadContextPresentation.ts`.
 * Render full media embeds only on the direct parent ancestor above the focused
 * note so deep ancestor chains stay compact and avoid cascading media reflows.
 */
export function shouldRenderThreadContextEmbeds(
  contextIndex: number,
  contextCount: number
): boolean {
  return (
    Number.isInteger(contextIndex) &&
    Number.isInteger(contextCount) &&
    contextIndex >= 0 &&
    contextCount > 0 &&
    contextIndex === contextCount - 1
  );
}

export interface ThreadReplyPresentation {
  shown: NostrEvent[];
  held: Set<string>;
}

/**
 * Ported from iris-social's `threadReplyPresentation.ts`.
 * Keep already-painted visible replies locked in place so late-arriving relay
 * replies never insert above the reader or reshuffle visible rows. Late replies
 * that would rank inside the painted visible prefix are held until requested;
 * replies sorting after the visible boundary append cleanly below, and the
 * viewer's own fresh reply appears immediately.
 */
export function presentThreadReplies(
  previous: ThreadReplyPresentation,
  ranked: readonly NostrEvent[],
  protectedCount: number,
  viewerPubkey: string | null,
  nowMs = Date.now()
): ThreadReplyPresentation {
  if (previous.shown.length === 0) {
    return { shown: ranked.slice(), held: new Set() };
  }

  const positions = new Map<string, number>();
  for (let i = 0; i < ranked.length; i++) {
    positions.set(ranked[i].id.toLowerCase(), i);
  }

  const clampedProtected = Math.max(0, Math.min(protectedCount, previous.shown.length));
  const prefix: NostrEvent[] = [];
  const pinned = new Set<string>();
  for (let i = 0; i < clampedProtected; i++) {
    const ev = previous.shown[i];
    const id = ev.id.toLowerCase();
    const nextIdx = positions.get(id);
    if (nextIdx !== undefined) {
      prefix.push(ranked[nextIdx]);
      pinned.add(id);
    }
  }

  const painted = new Set<string>();
  for (let i = 0; i < previous.shown.length; i++) {
    painted.add(previous.shown[i].id.toLowerCase());
  }

  let boundary = -1;
  for (let i = 0; i < prefix.length; i++) {
    const pos = positions.get(prefix[i].id.toLowerCase());
    if (pos !== undefined && pos > boundary) boundary = pos;
  }

  // Keep previously appended below-viewport rows in their painted order
  const paintedAppended: NostrEvent[] = [];
  for (let i = clampedProtected; i < previous.shown.length; i++) {
    const id = previous.shown[i].id.toLowerCase();
    const pos = positions.get(id);
    if (pos !== undefined && pos <= boundary && !pinned.has(id)) {
      paintedAppended.push(ranked[pos]);
      pinned.add(id);
    }
  }

  const normalizedViewer = viewerPubkey?.toLowerCase() ?? null;
  const held = new Set<string>();
  const shown: NostrEvent[] = [...prefix];
  const appended: NostrEvent[] = [];

  for (let i = 0; i < ranked.length; i++) {
    const ev = ranked[i];
    const id = ev.id.toLowerCase();
    if (pinned.has(id)) continue;

    const ageMs = nowMs - ev.created_at * 1000;
    const recentOwnReply =
      normalizedViewer !== null &&
      ev.pubkey.toLowerCase() === normalizedViewer &&
      ageMs >= -1_000 &&
      ageMs < 15_000;

    if (!painted.has(id) && !recentOwnReply && (previous.held.has(id) || i <= boundary)) {
      held.add(id);
    } else if (!recentOwnReply && i <= boundary) {
      appended.push(ev);
    } else {
      shown.push(ev);
    }
  }

  shown.push(...paintedAppended, ...appended);
  return { shown, held };
}
