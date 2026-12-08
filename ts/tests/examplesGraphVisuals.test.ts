import { describe, expect, it } from "vitest";
import * as nip19 from "nostr-tools/nip19";
import { parseAccountInput } from "../examples/src/utils/auth";
import { buildReplyEventDraft, parseNoteContent } from "../examples/src/utils/noteParser";
import {
  formatDisplayName,
  hasRealDisplayName,
  resolveDisplayName,
} from "../examples/src/utils/coolName";
import {
  CLUSTER_OTHER_CSS,
  CLUSTER_PALETTE_RGB,
  colorForClusterCss,
  colorForClusterRgb,
  computeFollowerStarSize,
  distanceBrilliance,
  shadeColorByDistance,
} from "../examples/src/graph/palette";
import {
  buildIrisEventUrl,
  extractEventActors,
  extractEventPreview,
  isEventRelevantToGraph,
  isRawEventRelevantToGraph,
  P2P_ALLOWED_KINDS,
  parseBolt11Sats,
  SOCIAL_LIVE_KINDS,
} from "../examples/src/utils/liveActivityStream";
import { CompactSocialGraph, DEFAULT_OVERMUTE_THRESHOLD } from "../examples/src/worker/compactGraph";
import {
  SPOTLIGHT_DIM,
  computeVoidReturnDirection,
  type CameraBasis3D,
} from "../examples/src/graph/webglRenderer";
import { FastProfileStore } from "../examples/src/worker/profileIndex";
import { SocialGraph } from "../src/SocialGraph";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

  it("generates distinct vivid colors for clusters beyond the curated 10-color palette", () => {
    const seen = new Set<string>();
    for (let cid = 0; cid < 60; cid++) {
      const rgb = colorForClusterRgb(cid);
      const css = colorForClusterCss(cid);
      expect(css).not.toBe(CLUSTER_OTHER_CSS);
      for (const ch of rgb) {
        expect(ch).toBeGreaterThanOrEqual(0);
        expect(ch).toBeLessThanOrEqual(1);
      }
      expect(luminance(rgb)).toBeGreaterThan(0.28);
      seen.add(css);
    }
    expect(seen.size).toBeGreaterThanOrEqual(55);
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
    ).toEqual({
      kind: 9735,
      icon: "zap",
      text: "21 sats · great post!",
      zapSats: 21,
      zapComment: "great post!",
    });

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

  it("builds social.iris.to URLs for notes, articles, and target posts of reactions/reposts/zaps", () => {
    const noteId = "1".repeat(64);
    const targetId = "2".repeat(64);
    const author = "3".repeat(64);

    const noteUrl = buildIrisEventUrl({ id: noteId, kind: 1, pubkey: author, tags: [] });
    expect(noteUrl).toMatch(/^https:\/\/social\.iris\.to\/note1/);

    const reactionUrl = buildIrisEventUrl({
      id: noteId,
      kind: 7,
      pubkey: author,
      tags: [["e", targetId]],
    });
    expect(reactionUrl).toMatch(/^https:\/\/social\.iris\.to\/note1/);
    expect(reactionUrl).not.toBe(noteUrl);

    const articleUrl = buildIrisEventUrl({
      id: noteId,
      kind: 30023,
      pubkey: author,
      tags: [["d", "hello-nostr"]],
    });
    expect(articleUrl).toMatch(/^https:\/\/social\.iris\.to\/naddr1/);

    expect(buildIrisEventUrl({ id: noteId, kind: 3, pubkey: author, tags: [] })).toBeUndefined();
    expect(buildIrisEventUrl({ id: noteId, kind: 10000, pubkey: author, tags: [] })).toBeUndefined();
    expect(extractEventPreview({ kind: 3, content: "", tags: [] })).toEqual({
      kind: 3,
      icon: "follow",
      text: "updated follows",
    });
    expect(extractEventPreview({ kind: 10000, content: "", tags: [] })).toEqual({
      kind: 10000,
      icon: "mute",
      text: "updated mutes",
    });
  });

  it("subscribes to follow and mute list kinds without treating list #p tags as mentions", () => {
    expect(SOCIAL_LIVE_KINDS).toContain(3);
    expect(SOCIAL_LIVE_KINDS).toContain(10000);
    expect(P2P_ALLOWED_KINDS).toContain(3);
    expect(P2P_ALLOWED_KINDS).toContain(10000);

    const author = "a".repeat(64);
    const target1 = "b".repeat(64);
    const target2 = "c".repeat(64);
    expect(
      extractEventActors({
        kind: 3,
        pubkey: author,
        tags: [
          ["p", target1],
          ["p", target2],
        ],
      })
    ).toEqual({ sender: author, mentions: [] });
    expect(
      extractEventActors({
        kind: 10000,
        pubkey: author,
        tags: [
          ["p", target1],
          ["p", target2],
        ],
      })
    ).toEqual({ sender: author, mentions: [] });
  });
});

describe("CompactSocialGraph batch applyEvents", () => {
  it("applies batched kind 3 follow and kind 10000 mute updates once while ignoring stale lists", () => {
    const pk = (n: number) => n.toString(16).padStart(64, "0");
    const root = pk(1);
    const friend = pk(2);
    const friendOfFriend = pk(3);
    const mutedUser = pk(4);

    const g = CompactSocialGraph.empty(root);
    expect(
      g.applyEvents([
        { kind: 3, pubkey: root, created_at: 200, tags: [["p", friend]] },
        { kind: 3, pubkey: friend, created_at: 200, tags: [["p", friendOfFriend]] },
        { kind: 10000, pubkey: root, created_at: 200, tags: [["p", mutedUser]] },
      ])
    ).toBe(true);

    expect(g.isFollowing(root, friend)).toBe(true);
    expect(g.getFollowDistance(friendOfFriend)).toBe(2);
    expect(g.isMuting(root, mutedUser)).toBe(true);
    expect(g.isOvermuted(mutedUser)).toBe(true);

    // Older timestamps are rejected without mutating state
    expect(
      g.applyEvents([
        { kind: 3, pubkey: root, created_at: 100, tags: [] },
        { kind: 10000, pubkey: root, created_at: 100, tags: [] },
      ])
    ).toBe(false);
    expect(g.isFollowing(root, friend)).toBe(true);
    expect(g.isMuting(root, mutedUser)).toBe(true);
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

  it("accepts in-graph authors and rejects out-of-graph authors even when they tag visible users", () => {
    expect(isEventRelevantToGraph({ kind: 1, pubkey: inGraphA, tags: [] }, index)).toBe(true);
    // Out-of-graph spammer tagging an in-graph user in #p must be rejected (never misattributed to victim)
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: stranger, tags: [["p", inGraphB]] }, index)
    ).toBe(false);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: stranger, tags: [["p", lnurlServer]] }, index)
    ).toBe(false);
    // Kind 0 profile updates only apply to in-graph authors.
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
    // Out-of-graph zapper tagging an in-graph recipient must also be rejected
    expect(
      isEventRelevantToGraph(
        { kind: 9735, pubkey: lnurlServer, tags: [["p", inGraphA], ["P", stranger]] },
        index
      )
    ).toBe(false);
  });

  it("drops events authored or zapped by hidden/overmuted pubkeys even if present in index", () => {
    const hidden = new Set<string>([inGraphA]);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: inGraphA, tags: [["p", inGraphB]] }, index, hidden)
    ).toBe(false);
    expect(
      isEventRelevantToGraph(
        { kind: 9735, pubkey: lnurlServer, tags: [["p", inGraphB], ["P", inGraphA]] },
        index,
        hidden
      )
    ).toBe(false);
    expect(
      isEventRelevantToGraph(
        {
          kind: 9735,
          pubkey: lnurlServer,
          tags: [
            ["p", inGraphB],
            ["description", JSON.stringify({ pubkey: inGraphA })],
          ],
        },
        index,
        hidden
      )
    ).toBe(false);
    // Visible, non-overmuted in-graph author tagging another visible user is accepted.
    expect(
      isEventRelevantToGraph(
        { kind: 1, pubkey: inGraphB, tags: [["p", inGraphA]] },
        index,
        hidden
      )
    ).toBe(true);
  });

  it("drops out-of-graph relay frames before JSON.parse via isRawEventRelevantToGraph", () => {
    const hidden = new Set<string>([stranger]);
    const header = (kind: number, pubkey: string) => ({
      id: "0".repeat(64),
      pubkey,
      kind,
      created_at: 1_700_000_000,
    });
    const frame = (ev: Record<string, unknown>) => JSON.stringify(["EVENT", "s1", ev]);

    // Empty graph rejects everything.
    expect(isRawEventRelevantToGraph(header(1, inGraphA), frame({ tags: [] }), new Map())).toBe(false);
    // In-graph author accepted without scanning; hidden author rejected immediately.
    expect(isRawEventRelevantToGraph(header(1, inGraphA), frame({ tags: [] }), index, hidden)).toBe(true);
    expect(
      isRawEventRelevantToGraph(header(1, stranger), frame({ tags: [["p", inGraphA]] }), index, hidden)
    ).toBe(false);
    // Stranger kind 0 rejected even if tags mention an in-graph user.
    expect(
      isRawEventRelevantToGraph(header(0, lnurlServer), frame({ tags: [["p", inGraphA]] }), index, hidden)
    ).toBe(false);
    expect(isRawEventRelevantToGraph(header(0, inGraphA), frame({ tags: [] }), index, hidden)).toBe(true);
    // Out-of-graph kind 1 authors are dropped pre-parse even when tagging an in-graph user in #p.
    expect(
      isRawEventRelevantToGraph(header(1, lnurlServer), frame({ tags: [["p", "e".repeat(64)]] }), index, hidden)
    ).toBe(false);
    expect(
      isRawEventRelevantToGraph(
        header(1, lnurlServer),
        `["EVENT","s1",{"tags":[["p" , "${inGraphB.toUpperCase()}"]]}]`,
        index,
        hidden
      )
    ).toBe(false);
    // Kind 9735 checks zapper P tag and escaped description.pubkey in raw JSON (not #p recipient alone).
    expect(
      isRawEventRelevantToGraph(header(9735, lnurlServer), frame({ tags: [["P", inGraphA]] }), index, hidden)
    ).toBe(true);
    expect(
      isRawEventRelevantToGraph(header(9735, lnurlServer), frame({ tags: [["p", inGraphA]] }), index, hidden)
    ).toBe(false);
    expect(
      isRawEventRelevantToGraph(
        header(9735, lnurlServer),
        frame({ tags: [["description", JSON.stringify({ pubkey: inGraphB })]] }),
        index,
        hidden
      )
    ).toBe(true);
    expect(
      isRawEventRelevantToGraph(
        header(9735, lnurlServer),
        frame({ tags: [["description", JSON.stringify({ pubkey: "e".repeat(64) })]] }),
        index,
        hidden
      )
    ).toBe(false);
    // Non-relay sources: out-of-graph non-9735 rejected immediately; 9735 passes through to beforeVerify for zapper tags.
    expect(isRawEventRelevantToGraph(header(1, lnurlServer), undefined, index, hidden)).toBe(false);
    expect(isRawEventRelevantToGraph(header(9735, lnurlServer), undefined, index, hidden)).toBe(true);
  });
});

describe("overmuted user hiding (iris-social consensus) and distance pagination", () => {
  const pk = (n: number) => n.toString(16).padStart(64, "0");

  it("matches iris-social nearest-opinion overmute rule (threshold = 3) and hides overmuted users across every surface", () => {
    const root = pk(1);
    const alice = pk(2);
    const bob = pk(3);
    const carol = pk(4);
    const dave = pk(5);
    const spammer = pk(6);
    const popular = pk(7);
    const farMuted = pk(8);
    const directMuted = pk(9);
    const stranger = pk(10);

    const g = CompactSocialGraph.empty(root);
    // Root follows alice, bob, carol (distance 1) and mutes directMuted
    g.applyEvent({ kind: 3, pubkey: root, created_at: 10, tags: [["p", alice], ["p", bob], ["p", carol]] });
    g.applyEvent({ kind: 10000, pubkey: root, created_at: 11, tags: [["p", directMuted]] });
    // Nearest opinions of spammer at d=1: 1 follow (alice) vs 1 mute (bob) -> 1 * 3 > 1 => overmuted
    g.applyEvent({
      kind: 3,
      pubkey: alice,
      created_at: 20,
      tags: [["p", spammer], ["p", popular], ["p", dave], ["p", directMuted]],
    });
    g.applyEvent({ kind: 10000, pubkey: bob, created_at: 20, tags: [["p", spammer]] });
    // Popular has 3 follows and 1 mute at d=1 -> 1 * 3 > 3 is false => visible
    g.applyEvent({ kind: 3, pubkey: bob, created_at: 20, tags: [["p", popular]] });
    g.applyEvent({ kind: 3, pubkey: carol, created_at: 20, tags: [["p", popular], ["p", farMuted]] });
    g.applyEvent({ kind: 10000, pubkey: carol, created_at: 21, tags: [["p", popular]] });
    // farMuted has a closer follow at d=1 (carol) overriding a d=2 mute (dave) => visible
    g.applyEvent({ kind: 10000, pubkey: dave, created_at: 20, tags: [["p", farMuted]] });
    // Unreachable stranger muting alice must NOT overmute alice
    g.applyEvent({ kind: 10000, pubkey: stranger, created_at: 20, tags: [["p", alice]] });

    expect(DEFAULT_OVERMUTE_THRESHOLD).toBe(3);
    expect(g.isOvermuted(root)).toBe(false);
    expect(g.isOvermuted(alice)).toBe(false);
    expect(g.isOvermuted(directMuted)).toBe(true);
    expect(g.isOvermuted(spammer)).toBe(true);
    expect(g.isOvermuted(popular)).toBe(false);
    expect(g.isOvermuted(farMuted)).toBe(false);
    // At threshold=1, 1 mute vs 1 follow is NOT overmuted (matches SocialGraphUtils threshold=1)
    expect(g.isOvermuted(spammer, 1)).toBe(false);

    // Visual subgraph excludes spammer and directMuted completely (even when passed as focusPubKey)
    const sub = g.extractVisualSubgraph({
      maxDistance: 3,
      nodeLimit: 100,
      focusPubKey: spammer,
    });
    expect(sub.pubKeys).not.toContain(spammer);
    expect(sub.pubKeys).not.toContain(directMuted);
    expect(sub.pubKeys).toContain(popular);
    expect(sub.pubKeys).toContain(farMuted);
    expect(sub.focusIndex).toBe(-1);
    expect(sub.overmutedPubKeys).toContain(spammer);
    expect(sub.overmutedPubKeys).toContain(directMuted);
    // Distance 2 visible count excludes spammer & directMuted (leaving popular, dave, farMuted = 3)
    expect(sub.userCountByDistance[2]).toBe(3);
    expect(g.visibleSize().sizeByDistance[2]).toBe(3);

    // Distance lists (default + deterministic shuffle) exclude overmuted users and paginate cleanly
    const d2Default = Array.from(g.getDistanceUserIds(2, 0)).map((id) => g.strOf(id));
    expect(d2Default).toHaveLength(3);
    expect(d2Default[0]).toBe(popular); // highest follower count first
    expect(d2Default).not.toContain(spammer);
    expect(d2Default).not.toContain(directMuted);

    const d2ShuffleA = Array.from(g.getDistanceUserIds(2, 42)).map((id) => g.strOf(id));
    const d2ShuffleB = Array.from(g.getDistanceUserIds(2, 42)).map((id) => g.strOf(id));
    expect(d2ShuffleA).toEqual(d2ShuffleB);
    expect(new Set(d2ShuffleA)).toEqual(new Set([popular, dave, farMuted]));

    // Sampling & topUsersAtDistance & relations exclude overmuted users
    expect(g.topUsersAtDistance(2, 10).map((id) => g.strOf(id))).not.toContain(spammer);
    expect(g.sampleUsersByDistance(2, 10).map((id) => g.strOf(id))).not.toContain(spammer);
    const aliceFollows = Array.from(g.getSortedRelationIds(alice, "following")).map((id) => g.strOf(id));
    expect(aliceFollows).not.toContain(spammer);
    expect(aliceFollows).not.toContain(directMuted);
    expect(g.visibleFollowingCountById(g.idOf(alice))).toBe(aliceFollows.length);

    // Search excludes overmuted users completely
    const store = new FastProfileStore();
    store.loadRows(
      [
        [spammer, "Crypto Bot", "bot@spam.test", ""],
        [directMuted, "Crypto Muted", "muted@spam.test", ""],
        [popular, "Crypto Good", "good@iris.to", ""],
      ],
      "test"
    );
    const hits = store.search("crypto", g, 10);
    expect(hits.map((h) => h.pubKey)).toEqual([popular]);

    // Live kind 10000 unmute immediately restores visibility
    g.applyEvent({ kind: 10000, pubkey: bob, created_at: 30, tags: [] });
    expect(g.isOvermuted(spammer)).toBe(false);
    expect(g.visibleSize().sizeByDistance[2]).toBe(4);
    expect(store.search("crypto", g, 10).map((h) => h.pubKey)).toContain(spammer);
  });

  it("matches SocialGraph.isOvermuted(pk, 3) exactly on real mobile snapshot", async () => {
    const tsRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
    const ROOT = "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";
    const bytes = new Uint8Array(fs.readFileSync(path.join(tsRoot, "data/socialGraph.bin")));
    const ref = await SocialGraph.fromBinary(ROOT, bytes);
    const compact = CompactSocialGraph.fromBinary(ROOT, bytes);

    const refOvermuted = new Set<string>();
    const compactOvermuted = new Set<string>(compact.getOvermutedPubKeys());
    for (const [d] of Object.entries(ref.size().sizeByDistance)) {
      for (const pk of ref.getUsersByFollowDistance(Number(d))) {
        if (ref.isOvermuted(pk, DEFAULT_OVERMUTE_THRESHOLD)) {
          refOvermuted.add(pk);
          expect(compact.isOvermuted(pk)).toBe(true);
        } else {
          expect(compact.isOvermuted(pk)).toBe(false);
        }
      }
    }
    for (const pk of refOvermuted) {
      expect(compactOvermuted.has(pk)).toBe(true);
    }
    const sub = compact.extractVisualSubgraph({ maxDistance: 3, nodeLimit: 5000 });
    for (const pk of sub.pubKeys) {
      expect(refOvermuted.has(pk)).toBe(false);
    }
  });

  it("prunes transitive accounts reachable only through overmuted hubs from graph, isInSocialGraph, and live ingress", () => {
    const root = "1".repeat(64);
    const alice = "2".repeat(64);
    const bob = "3".repeat(64);
    const overmutedHub = "4".repeat(64);
    const bot = "5".repeat(64);
    const botChild = "6".repeat(64);
    const dualUser = "7".repeat(64);

    const g = CompactSocialGraph.empty(root);
    g.applyEvent({ kind: 3, pubkey: root, created_at: 10, tags: [["p", alice], ["p", bob]] });
    // alice follows overmutedHub, bob mutes overmutedHub -> 1*3 > 1 => overmutedHub is overmuted at d=2
    g.applyEvent({ kind: 3, pubkey: alice, created_at: 20, tags: [["p", overmutedHub]] });
    g.applyEvent({ kind: 10000, pubkey: bob, created_at: 20, tags: [["p", overmutedHub]] });
    // overmutedHub follows bot and dualUser; bot follows botChild; bob also follows dualUser
    g.applyEvent({
      kind: 3,
      pubkey: overmutedHub,
      created_at: 30,
      tags: [["p", bot], ["p", dualUser]],
    });
    g.applyEvent({ kind: 3, pubkey: bot, created_at: 30, tags: [["p", botChild]] });
    g.applyEvent({ kind: 3, pubkey: bob, created_at: 30, tags: [["p", dualUser]] });

    expect(g.isOvermuted(overmutedHub)).toBe(true);
    expect(g.isOvermuted(bot)).toBe(false);
    // Accounts reachable only via overmutedHub have 0 visible followers and must be outside the visible graph
    expect(g.visibleFollowerCountById(g.idOf(bot))).toBe(0);
    expect(g.getDistanceById(g.idOf(bot))).toBe(1000);
    expect(g.getDistanceById(g.idOf(botChild))).toBe(1000);
    expect(g.isInSocialGraph(bot)).toBe(false);
    expect(g.isInSocialGraph(botChild)).toBe(false);
    // dualUser still has a non-overmuted path via bob (d=2)
    expect(g.getDistanceById(g.idOf(dualUser))).toBe(2);
    expect(g.isInSocialGraph(dualUser)).toBe(true);

    const sub = g.extractVisualSubgraph({ maxDistance: 1000, nodeLimit: 0, focusPubKey: bot });
    expect(sub.pubKeys).not.toContain(overmutedHub);
    expect(sub.pubKeys).not.toContain(bot);
    expect(sub.pubKeys).not.toContain(botChild);
    expect(sub.pubKeys).toContain(dualUser);
    expect(sub.focusIndex).toBe(-1);

    // Live ingress filter drops bot spam before JSON.parse and before Schnorr verification
    const pkMap = new Map(sub.pubKeys.map((pk, idx) => [pk, idx]));
    const hidden = new Set(sub.overmutedPubKeys);
    expect(
      isRawEventRelevantToGraph(
        { id: "a".repeat(64), pubkey: bot, kind: 1, created_at: 100 },
        JSON.stringify({ id: "a".repeat(64), pubkey: bot, kind: 1, tags: [["p", root]] }),
        pkMap,
        hidden
      )
    ).toBe(false);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: bot, tags: [["p", root]] }, pkMap, hidden)
    ).toBe(false);
    expect(
      isEventRelevantToGraph({ kind: 1, pubkey: dualUser, tags: [] }, pkMap, hidden)
    ).toBe(true);

    // Verify on real expanded snapshot: every non-root visible graph user has >= 1 visible follower,
    // and b304a0e1... (followed only by overmuted hub) is excluded from graph and ingress.
    const tsRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
    const ROOT = "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";
    const expanded = CompactSocialGraph.fromBinary(
      ROOT,
      new Uint8Array(fs.readFileSync(path.join(tsRoot, "examples/public/social-graph-expanded.bin")))
    );
    const phantomSpammer = "b304a0e12043d31cab25f4aae654dd7f52176a108ff0f9c2280cf390525d2798";
    expect(expanded.visibleFollowerCountById(expanded.idOf(phantomSpammer))).toBe(0);
    expect(expanded.getDistanceById(expanded.idOf(phantomSpammer))).toBe(1000);
    expect(expanded.isInSocialGraph(phantomSpammer)).toBe(false);

    const fullSub = expanded.extractVisualSubgraph({
      maxDistance: 1000,
      nodeLimit: 0,
      focusPubKey: phantomSpammer,
    });
    expect(fullSub.pubKeys).not.toContain(phantomSpammer);
    expect(fullSub.focusIndex).toBe(-1);
    for (let i = 1; i < fullSub.pubKeys.length; i++) {
      expect(expanded.visibleFollowerCountById(expanded.idOf(fullSub.pubKeys[i]))).toBeGreaterThan(0);
    }
  });

  it("stops propagating outgoing follows through bad-neighborhood bridges while keeping the bridge itself visible", async () => {
    const pk = (n: number) => n.toString(16).padStart(64, "0");
    const root = pk(1);
    const bridge = pk(2);
    const bridgeChild = pk(3);
    const goodFriend = pk(4);
    const sharedChild = pk(5);
    const badTargets = Array.from({ length: 12 }, (_, i) => pk(100 + i));
    const goodTargets = Array.from({ length: 10 }, (_, i) => pk(200 + i));

    const sg = new SocialGraph(root);
    sg.handleEvent({
      kind: 3,
      pubkey: root,
      created_at: 10,
      tags: [["p", bridge], ["p", goodFriend]],
    });
    // Root directly mutes 12 targets so they are overmuted.
    sg.handleEvent({
      kind: 10000,
      pubkey: root,
      created_at: 11,
      tags: badTargets.map((t) => ["p", t]),
    });
    // Bridge follows 12 overmuted targets + bridgeChild + sharedChild + 10 good targets (~50% overmuted >= 10%, >= 10).
    sg.handleEvent({
      kind: 3,
      pubkey: bridge,
      created_at: 12,
      tags: [...badTargets, ...goodTargets, bridgeChild, sharedChild].map((t) => ["p", t]),
    });
    sg.handleEvent({
      kind: 3,
      pubkey: goodFriend,
      created_at: 13,
      tags: [["p", sharedChild]],
    });

    const bytes = await sg.toBinary();
    const g = CompactSocialGraph.fromBinary(root, bytes);

    expect(g.isOvermuted(bridge)).toBe(false);
    expect(g.isInSocialGraph(bridge)).toBe(true);
    expect(g.getDistanceById(g.idOf(bridge))).toBe(1);
    // Exclusive child of bridge is NOT propagated into visible graph
    expect(g.isInSocialGraph(bridgeChild)).toBe(false);
    expect(g.getDistanceById(g.idOf(bridgeChild))).toBe(1000);
    // Shared child reached via goodFriend stays visible
    expect(g.isInSocialGraph(sharedChild)).toBe(true);
    expect(g.getDistanceById(g.idOf(sharedChild))).toBe(2);

    const sub = g.extractVisualSubgraph({ maxDistance: 3, nodeLimit: 100 });
    expect(sub.pubKeys).toContain(bridge);
    expect(sub.pubKeys).toContain(sharedChild);
    expect(sub.pubKeys).not.toContain(bridgeChild);
  });
});

describe("3D void-return directional arrow math", () => {
  function basisFromYawPitch(yaw: number, pitch: number): CameraBasis3D {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    return {
      fx: -sy * cp,
      fy: -sp,
      fz: -cy * cp,
      rx: cy,
      ry: 0,
      rz: -sy,
      ux: -sy * sp,
      uy: cp,
      uz: -cy * sp,
    };
  }

  function makePerspectiveMvp(
    camX: number,
    camY: number,
    camZ: number,
    basis: CameraBasis3D,
    aspect = 16 / 10
  ): Float32Array {
    const fovY = Math.PI / 3.4;
    const near = 2;
    const far = 9000;
    const f = 1 / Math.tan(fovY * 0.5);
    const nf = 1 / (near - far);
    const proj = new Float32Array(16);
    proj[0] = f / aspect;
    proj[5] = f;
    proj[10] = (far + near) * nf;
    proj[11] = -1;
    proj[14] = 2 * far * near * nf;

    const view = new Float32Array(16);
    view[0] = basis.rx; view[4] = basis.ry; view[8] = basis.rz;
    view[12] = -(basis.rx * camX + basis.ry * camY + basis.rz * camZ);
    view[1] = basis.ux; view[5] = basis.uy; view[9] = basis.uz;
    view[13] = -(basis.ux * camX + basis.uy * camY + basis.uz * camZ);
    view[2] = -basis.fx; view[6] = -basis.fy; view[10] = -basis.fz;
    view[14] = basis.fx * camX + basis.fy * camY + basis.fz * camZ;
    view[15] = 1;

    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          proj[r] * view[c * 4] +
          proj[4 + r] * view[c * 4 + 1] +
          proj[8 + r] * view[c * 4 + 2] +
          proj[12 + r] * view[c * 4 + 3];
      }
    }
    return out;
  }

  it("returns null when any graph node is visible inside the 3D frustum", () => {
    const positions = new Float32Array([0, 0, 0, 50, 20, -10]);
    const basis = basisFromYawPitch(0, 0);
    const mvp = makePerspectiveMvp(0, 0, 500, basis);
    expect(computeVoidReturnDirection(positions, 2, mvp, 0, 0, 500, basis)).toBeNull();
  });

  it("points right, left, up, and down along the shortest turn back to the graph", () => {
    const positions = new Float32Array([0, 0, 0]);

    // Turned 90° left (yaw = +pi/2) -> graph is to the RIGHT (+x)
    const turnedLeft = basisFromYawPitch(Math.PI / 2, 0);
    const indRight = computeVoidReturnDirection(
      positions,
      1,
      makePerspectiveMvp(0, 0, 500, turnedLeft),
      0,
      0,
      500,
      turnedLeft
    );
    expect(indRight).not.toBeNull();
    expect(indRight!.dirX).toBeGreaterThan(0.95);
    expect(Math.abs(indRight!.dirY)).toBeLessThan(0.05);

    // Turned 90° right (yaw = -pi/2) -> graph is to the LEFT (-x)
    const turnedRight = basisFromYawPitch(-Math.PI / 2, 0);
    const indLeft = computeVoidReturnDirection(
      positions,
      1,
      makePerspectiveMvp(0, 0, 500, turnedRight),
      0,
      0,
      500,
      turnedRight
    );
    expect(indLeft).not.toBeNull();
    expect(indLeft!.dirX).toBeLessThan(-0.95);

    // Pitched upward (pitch = -1.2) -> graph is BELOW (+y in Canvas2D)
    const pitchedUp = basisFromYawPitch(0, -1.2);
    const indDown = computeVoidReturnDirection(
      positions,
      1,
      makePerspectiveMvp(0, 0, 500, pitchedUp),
      0,
      0,
      500,
      pitchedUp
    );
    expect(indDown).not.toBeNull();
    expect(indDown!.dirY).toBeGreaterThan(0.95);

    // Pitched downward (pitch = +1.2) -> graph is ABOVE (-y in Canvas2D)
    const pitchedDown = basisFromYawPitch(0, 1.2);
    const indUp = computeVoidReturnDirection(
      positions,
      1,
      makePerspectiveMvp(0, 0, 500, pitchedDown),
      0,
      0,
      500,
      pitchedDown
    );
    expect(indUp).not.toBeNull();
    expect(indUp!.dirY).toBeLessThan(-0.95);
  });

  it("picks the nearest wing of the graph rather than a farther center when turning slightly sees it", () => {
    // Camera at (0, 0, 500) looking along +X (yaw = -pi/2):
    // Center is at (-100, 0, 0) (left/behind), while a wing star at (300, 220, 420) is up-right & much closer in angle!
    const positions = new Float32Array([
      -100, 0, 0,
      300, 220, 420,
    ]);
    const basis = basisFromYawPitch(-Math.PI / 2, 0);
    const mvp = makePerspectiveMvp(0, 0, 500, basis);
    const ind = computeVoidReturnDirection(positions, 2, mvp, 0, 0, 500, basis);
    expect(ind).not.toBeNull();
    // Wing star is ABOVE (+Y -> dirY < 0)
    expect(ind!.dirY).toBeLessThan(-0.7);
    expect(ind!.targetX).toBe(300);
  });

  it("deterministically shuffles profile relation IDs per seed and relation without duplicates", () => {
    const root = "a".repeat(64);
    const follows = Array.from({ length: 16 }, (_, i) =>
      (i + 1).toString(16).padStart(64, "0")
    );
    const g = CompactSocialGraph.empty(root);
    g.applyEvent({
      kind: 3,
      pubkey: root,
      created_at: 10,
      tags: follows.map((pk) => ["p", pk]),
    });
    for (let i = 0; i < follows.length; i++) {
      g.applyEvent({
        kind: 3,
        pubkey: follows[i],
        created_at: 10,
        tags: [["p", root]],
      });
    }

    const defaultFollows = Array.from(g.getSortedRelationIds(root, "following", 0)).map((id) =>
      g.strOf(id)
    );
    const shuffleA1 = Array.from(g.getSortedRelationIds(root, "following", 12345)).map((id) =>
      g.strOf(id)
    );
    const shuffleA2 = Array.from(g.getSortedRelationIds(root, "following", 12345)).map((id) =>
      g.strOf(id)
    );
    const shuffleB = Array.from(g.getSortedRelationIds(root, "following", 98765)).map((id) =>
      g.strOf(id)
    );
    const shuffleFollowers = Array.from(g.getSortedRelationIds(root, "followers", 12345)).map(
      (id) => g.strOf(id)
    );

    expect(shuffleA1).toEqual(shuffleA2);
    expect(new Set(shuffleA1)).toEqual(new Set(defaultFollows));
    expect(shuffleA1).not.toEqual(defaultFollows);
    expect(shuffleA1).not.toEqual(shuffleB);
    expect(shuffleA1).not.toEqual(shuffleFollowers);
  });
});

describe("@npub and @nprofile mention support (graph.iris.to)", () => {
  it("parses @npub and @nprofile mentions in notes and bios without breaking emails or URLs", () => {
    const aliceHex = "a".repeat(64);
    const bobHex = "b".repeat(64);
    const aliceNpub = nip19.npubEncode(aliceHex);
    const bobNprofile = nip19.nprofileEncode({ pubkey: bobHex, relays: ["wss://relay.iris.to"] });

    const parsed = parseNoteContent(
      `gm @${aliceNpub}, cc (@${bobNprofile})! email user@${aliceNpub} https://iris.to/@${aliceNpub}`
    );
    expect(parsed.segments.filter((s) => s.type === "mention")).toEqual([
      { type: "mention", pubkey: aliceHex, bech32: aliceNpub },
      { type: "mention", pubkey: bobHex, bech32: bobNprofile },
    ]);
    expect(parsed.segments.filter((s) => s.type === "link")).toEqual([
      expect.objectContaining({ type: "link", url: `https://iris.to/@${aliceNpub}` }),
    ]);

    const bio = parseNoteContent(`Building with @${aliceNpub} https://cdn.example.com/pic.png`, undefined, {
      liftMedia: false,
    });
    expect(bio.media).toEqual([]);
    expect(bio.segments.some((s) => s.type === "mention" && s.pubkey === aliceHex)).toBe(true);
    expect(bio.segments.some((s) => s.type === "link" && s.url === "https://cdn.example.com/pic.png")).toBe(true);

    const preview = extractEventPreview({
      kind: 1,
      content: `hello @${aliceNpub} world`,
      tags: [],
    });
    expect(preview).toEqual({ kind: 1, icon: "note", text: "hello world" });

    const reply = buildReplyEventDraft(
      { id: "1".repeat(64), pubkey: bobHex, tags: [] },
      `thanks @${aliceNpub}!`,
      null,
      100
    );
    expect(reply.tags).toEqual(expect.arrayContaining([["p", bobHex], ["p", aliceHex]]));

    const parsedAccount = parseAccountInput(`@${aliceNpub}`);
    expect(parsedAccount.kind).toBe("account");
    if (parsedAccount.kind === "account") {
      expect(parsedAccount.account.pubkey).toBe(aliceHex);
    }
  });
});

describe("spotlight background dimming & graph stability invariants", () => {
  it("dims all background layers visibly (0 < scale < 1) rather than hiding them", () => {
    for (const [key, value] of Object.entries(SPOTLIGHT_DIM)) {
      expect(value, `SPOTLIGHT_DIM.${key}`).toBeGreaterThan(0.2);
      expect(value, `SPOTLIGHT_DIM.${key}`).toBeLessThan(0.8);
    }
    // Effective star brightness in WebGL (nodeColorScale * nodeAlphaScale) stays clearly legible above #090b13
    expect(SPOTLIGHT_DIM.nodeColorScale * SPOTLIGHT_DIM.nodeAlphaScale).toBeGreaterThan(0.2);
    // Background edges remain visibly dimmed (never 0)
    expect(SPOTLIGHT_DIM.edgeColorScale * SPOTLIGHT_DIM.edgeAlphaScale).toBeGreaterThan(0.18);
  });

  it("keeps Clusters selector visible regardless of Color mode and avoids non-root layoutVersion bumps in ProfileCard", () => {
    const examplesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "examples", "src");
    const networkGraphSrc = fs.readFileSync(path.join(examplesDir, "cards", "NetworkGraph.svelte"), "utf8");
    const profileCardSrc = fs.readFileSync(path.join(examplesDir, "cards", "ProfileCard.svelte"), "utf8");
    const layoutWorkerSrc = fs.readFileSync(path.join(examplesDir, "graph", "layoutWorker.ts"), "utf8");

    // Clusters selector must not be hidden when switching Color to Distance
    expect(networkGraphSrc).toContain('ariaLabel="Maximum clusters"');
    expect(networkGraphSrc).not.toMatch(/\{#if\s+colorMode\s*===\s*"clusters"\}\s*<GlassSelect[^>]*ariaLabel="Maximum clusters"/s);

    // ProfileCard relay list refreshes must only pass refreshLayout when affecting the active root
    expect(profileCardSrc).not.toContain("applyEvents([event], true)");
    expect(profileCardSrc).toContain("const affectsRoot = pk === normalizedCurrentUser;");
    expect(profileCardSrc).toContain("applyEvents([event], affectsRoot)");

    // layoutWorker patch must strictly pin existing nodes (pinnedMask[i] === 1) instead of drifting them
    expect(layoutWorkerSrc).toContain("if (!hasUnpinned || !msg.hasChanges || N <= 1)");
    expect(layoutWorkerSrc).not.toContain("isWarmExisting");
  });
});
