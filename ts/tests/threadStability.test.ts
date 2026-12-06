import { describe, expect, it } from "vitest";
import type { NostrEvent } from "nostr-pubsub";
import {
  planThreadViewportAnchor,
  presentThreadReplies,
  shouldRenderThreadContextEmbeds,
} from "../examples/src/utils/threadStability";

function makeReply(id: string, pubkey: string, createdAt: number): NostrEvent {
  return {
    id,
    pubkey,
    kind: 1,
    created_at: createdAt,
    tags: [],
    content: `reply ${id}`,
    sig: "0".repeat(128),
  };
}

describe("threadStability", () => {
  it("computes bottom reserve padding so main note stays anchored even at scrollTop 0", () => {
    const plan = planThreadViewportAnchor({
      anchorTopBefore: 80,
      anchorTopAfter: 260,
      clientHeight: 600,
      currentOffset: 0,
      scrollHeight: 640,
    });
    expect(plan).toEqual({
      targetOffset: 180,
      bottomReservePx: 140,
    });

    // Sub-pixel drift is ignored
    expect(
      planThreadViewportAnchor({
        anchorTopBefore: 80,
        anchorTopAfter: 80.5,
        clientHeight: 600,
        currentOffset: 0,
        scrollHeight: 640,
      })
    ).toBeNull();
  });

  it("renders media embeds only on the direct parent ancestor", () => {
    expect(shouldRenderThreadContextEmbeds(0, 1)).toBe(true);
    expect(shouldRenderThreadContextEmbeds(0, 3)).toBe(false);
    expect(shouldRenderThreadContextEmbeds(1, 3)).toBe(false);
    expect(shouldRenderThreadContextEmbeds(2, 3)).toBe(true);
  });

  it("locks painted visible replies in place, holds late higher-ranked replies, and admits own reply", () => {
    const r1 = makeReply("a".repeat(64), "1".repeat(64), 1_700_000_100);
    const r2 = makeReply("b".repeat(64), "2".repeat(64), 1_700_000_050);
    const lateHigher = makeReply("c".repeat(64), "3".repeat(64), 1_700_000_200);
    const lateLower = makeReply("d".repeat(64), "4".repeat(64), 1_700_000_010);
    const viewerPk = "9".repeat(64);
    const nowSec = 1_700_000_300;
    const ownReply = makeReply("e".repeat(64), viewerPk, nowSec - 1);

    // Initial paint
    const p1 = presentThreadReplies({ shown: [], held: new Set() }, [r1, r2], 0, viewerPk, nowSec * 1000);
    expect(p1.shown.map((e) => e.id)).toEqual([r1.id, r2.id]);
    expect(p1.held.size).toBe(0);

    // Late replies arrive: lateHigher sorts ahead of r1 (held), lateLower sorts after r2 (appended), ownReply appears immediately
    const p2 = presentThreadReplies(
      p1,
      [lateHigher, r1, r2, ownReply, lateLower],
      2,
      viewerPk,
      nowSec * 1000
    );
    expect(p2.shown.map((e) => e.id)).toEqual([r1.id, r2.id, ownReply.id, lateLower.id]);
    expect(Array.from(p2.held)).toEqual([lateHigher.id]);
  });
});
