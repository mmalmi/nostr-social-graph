import { describe, expect, it } from "vitest";
import {
  formatDisplayName,
  hasRealDisplayName,
  resolveDisplayName,
} from "../examples/src/utils/coolName";
import {
  CLUSTER_PALETTE_RGB,
  computeFollowerStarSize,
  distanceBrilliance,
  shadeColorByDistance,
} from "../examples/src/graph/palette";
import {
  extractEventPreview,
  isEventRelevantToGraph,
  parseBolt11Sats,
} from "../examples/src/utils/liveActivityStream";
import { CompactSocialGraph } from "../examples/src/worker/compactGraph";

const SAMPLE_PUBKEY =
  "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";

describe("placeholder display name resolution", () => {
  it("recognizes explicit names and non-underscore nip05 handles as real", () => {
    expect(hasRealDisplayName("Sirius", undefined)).toBe(true);
    expect(hasRealDisplayName("  Martti  ", undefined)).toBe(true);
    expect(hasRealDisplayName("", "alice@example.com")).toBe(true);

    expect(resolveDisplayName("Sirius", SAMPLE_PUBKEY)).toEqual({
      text: "Sirius",
      isPlaceholder: false,
    });
    expect(resolveDisplayName("", SAMPLE_PUBKEY, "alice@example.com")).toEqual({
      text: "alice",
      isPlaceholder: false,
    });
  });

  it("marks coolName fallbacks (missing name and blank or _@ nip05) as placeholders", () => {
    expect(hasRealDisplayName("", undefined)).toBe(false);
    expect(hasRealDisplayName("   ", "_@example.com")).toBe(false);
    expect(hasRealDisplayName(undefined, "@example.com")).toBe(false);

    const resolved = resolveDisplayName("", SAMPLE_PUBKEY, "_@iris.to");
    expect(resolved.isPlaceholder).toBe(true);
    expect(resolved.text).toBe(formatDisplayName("", SAMPLE_PUBKEY, "_@iris.to"));
    expect(resolved.text.length).toBeGreaterThan(3);
  });
});

describe("follower-based star sizing", () => {
  it("scales monotonically with follower count with a strong visual dynamic range", () => {
    const counts = [0, 5, 25, 100, 1000, 10000, 100000, 200000];
    const sizes = counts.map((c) => computeFollowerStarSize(c, false, 200000));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]).toBeGreaterThan(sizes[i - 1]);
    }
    expect(sizes[sizes.length - 1] / sizes[0]).toBeGreaterThan(7);
  });

  it("gives root a prominent minimum size even when follower count is low", () => {
    const rootLow = computeFollowerStarSize(3, true, 150000);
    const leafLow = computeFollowerStarSize(3, false, 150000);
    expect(rootLow).toBeGreaterThanOrEqual(12.5);
    expect(rootLow).toBeGreaterThan(leafLow * 4);
  });

  it("scales hubs up cleanly on small graphs whose max follower count is modest", () => {
    const smallGraphHub = computeFollowerStarSize(200, false, 200);
    const largeGraphSameCount = computeFollowerStarSize(200, false, 200000);
    expect(smallGraphHub).toBeGreaterThan(largeGraphSameCount * 2);
  });
});

describe("distance-modulated cluster coloring & brilliance", () => {
  const luminance = ([r, g, b]: [number, number, number]) =>
    0.299 * r + 0.587 * g + 0.114 * b;

  it("brightens 1° direct follows and deepens 3°–4°+ outer rings relative to 2°", () => {
    for (const base of CLUSTER_PALETTE_RGB) {
      const d1 = shadeColorByDistance(base, 1);
      const d2 = shadeColorByDistance(base, 2);
      const d3 = shadeColorByDistance(base, 3);
      const d4 = shadeColorByDistance(base, 4);

      expect(d2).toEqual(base);
      expect(luminance(d1)).toBeGreaterThan(luminance(d2));
      expect(luminance(d2)).toBeGreaterThan(luminance(d3));
      expect(luminance(d3)).toBeGreaterThan(luminance(d4));
      for (const c of [...d1, ...d2, ...d3, ...d4]) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
  });

  it("steps down brilliance monotonically by follow distance", () => {
    for (const mode of ["clusters", "distance"] as const) {
      const b1 = distanceBrilliance(1, mode);
      const b2 = distanceBrilliance(2, mode);
      const b3 = distanceBrilliance(3, mode);
      const b4 = distanceBrilliance(4, mode);
      expect(b1).toBe(1);
      expect(b1).toBeGreaterThan(b2);
      expect(b2).toBeGreaterThan(b3);
      expect(b3).toBeGreaterThan(b4);
      expect(b4).toBeGreaterThan(0);
    }
  });
});

describe("live Nostr event preview extraction (iris-social kinds)", () => {
  it("parses bolt11 sats amounts cleanly", () => {
    expect(parseBolt11Sats("lnbc210n1p0example")).toBe(21);
    expect(parseBolt11Sats("lnbc15u1p0example")).toBe(1500);
    expect(parseBolt11Sats("lnbc1m1p0example")).toBe(100000);
    expect(parseBolt11Sats("not-an-invoice")).toBeNull();
  });

  it("extracts compact previews & semantic icons for known event kinds", () => {
    expect(
      extractEventPreview({
        kind: 1,
        content: "gm nostr https://example.com/pic.png nostr:npub1g53mukxnjkcmr94fhryzkqutdz2ukq4ks0gvy5af25rgmwsl4ngq43drvk",
        tags: [],
      })
    ).toEqual({ kind: 1, icon: "note", text: "gm nostr" });

    expect(
      extractEventPreview({
        kind: 1,
        content: "https://cdn.example.com/sunset.jpg",
        tags: [],
      })
    ).toEqual({ kind: 1, icon: "note", text: "Photo" });

    expect(
      extractEventPreview({
        kind: 9735,
        content: "",
        tags: [
          ["bolt11", "lnbc210n1p0test"],
          ["description", JSON.stringify({ content: "great post!" })],
        ],
      })
    ).toEqual({ kind: 9735, icon: "zap", text: "21 sats · great post!" });

    expect(
      extractEventPreview({ kind: 7, content: "+", tags: [] })
    ).toEqual({ kind: 7, icon: "reaction" });

    expect(
      extractEventPreview({ kind: 7, content: "🔥", tags: [] })
    ).toEqual({ kind: 7, icon: "reaction", reactionEmoji: "🔥" });

    expect(
      extractEventPreview({
        kind: 30023,
        content: "long body...",
        tags: [["title", "Decentralized Social Maps"]],
      })
    ).toEqual({ kind: 30023, icon: "article", text: "Decentralized Social Maps" });

    expect(
      extractEventPreview({
        kind: 20,
        content: "Helsinki harbor",
        tags: [],
      })
    ).toEqual({ kind: 20, icon: "photo", text: "Helsinki harbor" });

    expect(
      extractEventPreview({
        kind: 6,
        content: JSON.stringify({ content: "Bitcoin fixes this" }),
        tags: [],
      })
    ).toEqual({ kind: 6, icon: "repost", text: "Bitcoin fixes this" });
  });
});

describe("CompactSocialGraph sorted relation pagination", () => {
  it("orders relations by closeness (distance ascending) then follower count descending", () => {
    const pk = (n: number) => n.toString(16).padStart(64, "0");
    const root = pk(1);
    const d1Popular = pk(2);
    const d1Small = pk(3);
    const d2Node = pk(4);
    const d3Node = pk(5);

    const g = CompactSocialGraph.empty(root);
    g.applyEvent({ kind: 3, pubkey: root, created_at: 100, tags: [["p", d1Popular], ["p", d1Small]] });
    g.applyEvent({ kind: 3, pubkey: d1Small, created_at: 100, tags: [["p", d1Popular], ["p", d2Node]] });
    g.applyEvent({ kind: 3, pubkey: d2Node, created_at: 100, tags: [["p", d3Node], ["p", d1Popular]] });

    // d2Node follows d3Node (dist 3) and d1Popular (dist 1) -> d1Popular must come before d3Node
    const d2Follows = Array.from(g.getSortedRelationIds(d2Node, "following")).map((id) =>
      g.strOf(id)
    );
    expect(d2Follows).toEqual([d1Popular, d3Node]);

    // root follows d1Popular (3 followers) and d1Small (1 follower) -> d1Popular first
    const rootFollows = Array.from(g.getSortedRelationIds(root, "following")).map((id) =>
      g.strOf(id)
    );
    expect(rootFollows).toEqual([d1Popular, d1Small]);
  });
});

describe("isEventRelevantToGraph pre-verification filter", () => {
  const inGraphA = "a".repeat(64);
  const inGraphB = "b".repeat(64);
  const stranger = "c".repeat(64);
  const lnurlServer = "d".repeat(64);
  const index = new Map<string, number>([
    [inGraphA, 0],
    [inGraphB, 1],
  ]);

  it("rejects all events when graph index is empty", () => {
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: inGraphA, tags: [] }, new Map())
    ).toBe(false);
  });

  it("accepts in-graph authors and #p mentions, rejects unrelated events and stranger kind 0", () => {
    expect(isEventRelevantToGraph({ kind: 1, pubkey: inGraphA, tags: [] }, index)).toBe(true);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: stranger, tags: [["p", inGraphB]] }, index)
    ).toBe(true);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: stranger, tags: [["p", lnurlServer]] }, index)
    ).toBe(false);
    // Kind 0 profile updates only apply to the author, not #p tags.
    expect(
      isEventRelevantToGraph({ kind: 0, pubkey: stranger, tags: [["p", inGraphA]] }, index)
    ).toBe(false);
    expect(isEventRelevantToGraph({ kind: 0, pubkey: inGraphA, tags: [] }, index)).toBe(true);
  });

  it("checks NIP-57 zapper P tag and description pubkey for kind 9735 receipts", () => {
    expect(
      isEventRelevantToGraph(
        { kind: 9735, pubkey: lnurlServer, tags: [["P", inGraphA]] },
        index
      )
    ).toBe(true);
    expect(
      isEventRelevantToGraph(
        {
          kind: 9735,
          pubkey: lnurlServer,
          tags: [["description", JSON.stringify({ pubkey: inGraphB })]],
        },
        index
      )
    ).toBe(true);
    expect(
      isEventRelevantToGraph(
        {
          kind: 9735,
          pubkey: lnurlServer,
          tags: [["description", JSON.stringify({ pubkey: stranger })]],
        },
        index
      )
    ).toBe(false);
  });
});
