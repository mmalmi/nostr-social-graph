import { describe, expect, it } from "vitest";
import * as nip19 from "nostr-tools/nip19";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  applyFollowDeltasToContactsDraft,
  authStore,
  buildUpdatedContactsDraft,
  canWriteAccount,
  parseAccountInput,
  resolvePostSignInViewAs,
} from "../examples/src/utils/auth";
import {
  DEFAULT_GRAPH_MAX_CLUSTERS,
  DEFAULT_GRAPH_RELAYS,
  defaultGraphNodeLimit,
  GRAPH_MAX_CLUSTERS_OPTIONS,
  INFINITE_GRAPH_DISTANCE,
  INFINITE_GRAPH_MAX_CLUSTERS,
  INFINITE_GRAPH_NODE_LIMIT,
  normalizeAppSettings,
  normalizeRelayUrl,
  settingsStore,
} from "../examples/src/utils/settings";
import { CompactSocialGraph } from "../examples/src/worker/compactGraph";
import {
  compute3DFlyLookStep,
  compute3DOrbitPinchPanStep,
  compute3DPinchStrafeStep,
  computeCameraZoomBounds,
  computeDoubleClickWorldTarget,
  hasValidLayoutPositions,
  planIncrementalGraphPatch,
} from "../examples/src/graph/webglRenderer";
import { computeStickAxes } from "../examples/src/utils/touchFlight";
import {
  computeMobileSheetMetrics,
  computeMobileSheetVisual,
  resolveMobileSheetDetent,
} from "../examples/src/utils/mobileSheet";
import {
  buildHorizontalOverflowMask,
  computeHorizontalOverflowState,
  resolveHorizontalWheelDelta,
  shouldTriggerInfiniteScrollProximity,
} from "../examples/src/utils/infiniteScroll";
import {
  clearLoadedImageThumbnails,
  decodeBlurhash,
  getLoadedImageThumbnail,
  isValidBlurhash,
  parseImetaDim,
  rememberLoadedImageThumbnail,
  resolveBlurhashPreviewDimensions,
  selectModalImagePlaceholder,
} from "../examples/src/utils/blurhash";
import {
  clearHoveredGraphUser,
  getHoveredGraphUser,
  setHoveredGraphUser,
  subscribeHoveredGraphUser,
} from "../examples/src/utils/hoverHighlight";
import { LiveWhisperThrottle } from "../examples/src/utils/liveWhisperThrottle";
import { buildMediaModalSlides, wrapMediaIndex } from "../examples/src/utils/mediaModal";
import {
  formatDistanceTooltip,
  formatProfileDistanceLabel,
  getSocialDistanceIndicator,
  shouldShowDistancePill,
  SOCIAL_BADGE_COLORS,
} from "../examples/src/ui/badge";
import {
  buildReactionEventDraft,
  buildReplyEventDraft,
  buildRepostEventDraft,
  eventHasMedia,
  extractEmbeddedRepostEvent,
  extractEngagementActorPubkey,
  extractImetaMedia,
  extractReactionDisplay,
  extractReferencedEventId,
  formatCompactStat,
  formatRelativeNoteTime,
  getDirectReplyTargetId,
  getThreadRootEventId,
  isProfileInteractionEvent,
  isReplyEvent,
  mergeNoteEngagement,
  mergeNoteMedia,
  parseBolt11Sats,
  parseNoteContent,
  summarizeNoteEngagements,
} from "../examples/src/utils/noteParser";

const pk = (n: number) => n.toString(16).padStart(64, "0");

describe("examples auth & safe follow-list builder", () => {
  it("parses nsec, npub, nprofile, hex, and bunker:// inputs accurately", () => {
    const sk = generateSecretKey();
    const pub = getPublicKey(sk).toLowerCase();
    const nsec = nip19.nsecEncode(sk);
    const npub = nip19.npubEncode(pub);
    const nprofile = nip19.nprofileEncode({ pubkey: pub, relays: ["wss://temp.iris.to"] });

    const fromNsec = parseAccountInput(nsec);
    expect(fromNsec.kind).toBe("account");
    if (fromNsec.kind === "account") {
      expect(fromNsec.account.pubkey).toBe(pub);
      expect(fromNsec.account.method).toBe("nsec");
      expect(canWriteAccount(fromNsec.account)).toBe(true);
    }

    const fromNpub = parseAccountInput(`nostr:${npub}`);
    expect(fromNpub.kind).toBe("account");
    if (fromNpub.kind === "account") {
      expect(fromNpub.account.pubkey).toBe(pub);
      expect(fromNpub.account.method).toBe("npub");
      expect(canWriteAccount(fromNpub.account)).toBe(false);
    }

    const fromNprofile = parseAccountInput(nprofile);
    expect(fromNprofile.kind).toBe("account");
    if (fromNprofile.kind === "account") {
      expect(fromNprofile.account.pubkey).toBe(pub);
      expect(fromNprofile.account.method).toBe("npub");
    }

    const fromHex = parseAccountInput(pub.toUpperCase());
    expect(fromHex.kind).toBe("account");
    if (fromHex.kind === "account") {
      expect(fromHex.account.pubkey).toBe(pub);
      expect(fromHex.account.method).toBe("npub");
    }

    const fromBunker = parseAccountInput(`bunker://${pub}?relay=wss%3A%2F%2Ftemp.iris.to`);
    expect(fromBunker.kind).toBe("bunker");

    expect(parseAccountInput("not-a-valid-key").kind).toBe("invalid");

    // Defense-in-depth: createFreshAccount refuses key/bunker strings as display names
    expect(() => authStore.createFreshAccount(nsec)).toThrow(/Nostr key/i);
    expect(() => authStore.createFreshAccount(npub)).toThrow(/Nostr key/i);
    expect(() => authStore.createFreshAccount(`bunker://${pub}?relay=wss%3A%2F%2Ftemp.iris.to`)).toThrow(/Nostr key/i);
  });

  it("preserves relay hints, petnames, non-p tags, content, and monotonic created_at on follow/unfollow", () => {
    const alice = pk(1);
    const bob = pk(2);
    const carol = pk(3);

    const baseEvent = {
      created_at: 2_000_000_000,
      content: JSON.stringify({ "wss://relay.damus.io": { read: true, write: true } }),
      tags: [
        ["t", "nostr"],
        ["p", alice.toUpperCase(), "wss://relay.primal.net", "Alice"],
        ["p", bob, "wss://nos.lol"],
      ],
    };

    const followed = buildUpdatedContactsDraft(baseEvent, carol, true, 1_900_000_000);
    expect(followed.kind).toBe(3);
    expect(followed.created_at).toBe(2_000_000_001);
    expect(followed.content).toBe(baseEvent.content);
    expect(followed.tags).toEqual([
      ["t", "nostr"],
      ["p", alice, "wss://relay.primal.net", "Alice"],
      ["p", bob, "wss://nos.lol"],
      ["p", carol],
    ]);

    // Following an already-followed user does not duplicate the p tag
    const deduped = buildUpdatedContactsDraft(followed, alice, true, 2_000_000_010);
    expect(deduped.tags.filter((t) => t[0] === "p" && t[1] === alice)).toHaveLength(1);

    // Unfollowing removes only the target while keeping all other tags intact
    const unfollowed = buildUpdatedContactsDraft(followed, bob, false, 2_000_000_020);
    expect(unfollowed.tags).toEqual([
      ["t", "nostr"],
      ["p", alice, "wss://relay.primal.net", "Alice"],
      ["p", carol],
    ]);

    // Brand-new account with null baseEvent starts cleanly with the followed pubkey
    const fresh = buildUpdatedContactsDraft(null, carol, true, 1_700_000_000);
    expect(fresh).toEqual({
      kind: 3,
      created_at: 1_700_000_000,
      tags: [["p", carol]],
      content: "",
    });

    // Coalescing multiple rapid optimistic follow/unfollow deltas preserves existing metadata
    const dave = pk(4);
    const coalesced = applyFollowDeltasToContactsDraft(
      baseEvent,
      new Map([
        [carol, true],
        [dave, true],
        [bob, false],
      ]),
      1_900_000_000
    );
    expect(coalesced.created_at).toBe(2_000_000_001);
    expect(coalesced.content).toBe(baseEvent.content);
    expect(coalesced.tags).toEqual([
      ["t", "nostr"],
      ["p", alice, "wss://relay.primal.net", "Alice"],
      ["p", carol],
      ["p", dave],
    ]);
  });

  it("keeps default View as root when signed-in user has 0 follows and switches when they have follows", () => {
    const defaultRoot = pk(1);
    const newUser = pk(2);
    const otherUser = pk(3);

    // 0 follows -> keeps default root
    expect(
      resolvePostSignInViewAs({
        signedInPubkey: newUser,
        signedInFollowCount: 0,
        currentViewAs: defaultRoot,
        defaultRoot,
        manualViewAs: false,
      })
    ).toBe(defaultRoot);

    // 0 follows when currentViewAs pointed at self -> falls back to default root
    expect(
      resolvePostSignInViewAs({
        signedInPubkey: newUser,
        signedInFollowCount: 0,
        currentViewAs: newUser,
        defaultRoot,
        manualViewAs: false,
      })
    ).toBe(defaultRoot);

    // >0 follows -> switches viewAs to signed-in user
    expect(
      resolvePostSignInViewAs({
        signedInPubkey: newUser,
        signedInFollowCount: 12,
        currentViewAs: defaultRoot,
        defaultRoot,
        manualViewAs: false,
      })
    ).toBe(newUser);

    // >0 follows but user manually picked another View as target -> respects manual View as
    expect(
      resolvePostSignInViewAs({
        signedInPubkey: newUser,
        signedInFollowCount: 12,
        currentViewAs: otherUser,
        defaultRoot,
        manualViewAs: true,
      })
    ).toBe(otherUser);

    // >0 follows and user manually switched back to defaultRoot -> persists defaultRoot across reloads
    expect(
      resolvePostSignInViewAs({
        signedInPubkey: newUser,
        signedInFollowCount: 12,
        currentViewAs: defaultRoot,
        defaultRoot,
        manualViewAs: true,
      })
    ).toBe(defaultRoot);
  });
});

describe("examples settings store", () => {
  it("normalizes relay URLs and manages enable/disable/remove/reset", () => {
    expect(normalizeRelayUrl("relay.example.com/")).toBe("wss://relay.example.com");
    expect(normalizeRelayUrl("wss://temp.iris.to///")).toBe("wss://temp.iris.to");
    expect(normalizeRelayUrl("https://example.com")).toBeNull();
    expect(normalizeRelayUrl("")).toBeNull();

    settingsStore.resetAll();
    expect(settingsStore.getActiveRelays()).toEqual([...DEFAULT_GRAPH_RELAYS]);
    expect(settingsStore.getState().showMutes).toBe(false);
    expect(settingsStore.getState().showOvermuted).toBe(false);
    expect(settingsStore.getState().showAvatars).toBe(true);
    expect(settingsStore.getState().showClusterLabels).toBe(false);
    expect(settingsStore.getState().graphMaxDistance).toBe(INFINITE_GRAPH_DISTANCE);
    expect(settingsStore.getState().graphNodeLimit).toBeNull();
    expect(settingsStore.getState().graphMaxClusters).toBe(DEFAULT_GRAPH_MAX_CLUSTERS);
    expect(settingsStore.getState().graphColorMode).toBe("clusters");
    expect(settingsStore.getState().graphIs3D).toBe(false);
    expect(settingsStore.getState().graph3DFlyMode).toBe(false);
    expect(settingsStore.getState().liveEnabled).toBe(true);
    expect(settingsStore.getState().liveFeedOpen).toBeNull();

    settingsStore.update({
      showMutes: true,
      showOvermuted: true,
      showAvatars: false,
      showClusterLabels: true,
      graphMaxDistance: 2,
      graphNodeLimit: 10000,
      graphMaxClusters: 50,
      graphColorMode: "distance",
      graphIs3D: true,
      graph3DFlyMode: true,
      liveEnabled: false,
      liveFeedOpen: false,
    });
    expect(settingsStore.getState()).toMatchObject({
      showMutes: true,
      showOvermuted: true,
      showAvatars: false,
      showClusterLabels: true,
      graphMaxDistance: 2,
      graphNodeLimit: 10000,
      graphMaxClusters: 50,
      graphColorMode: "distance",
      graphIs3D: true,
      graph3DFlyMode: true,
      liveEnabled: false,
      liveFeedOpen: false,
    });

    // Compact node limit ladder (1k, 10k, 50k, 100k, 500k, ∞) & device-aware defaults
    for (const limit of [1000, 10000, 50000, 100000, 500000, INFINITE_GRAPH_NODE_LIMIT]) {
      expect(normalizeAppSettings({ graphNodeLimit: limit }).graphNodeLimit).toBe(limit);
    }
    for (const maxClusters of GRAPH_MAX_CLUSTERS_OPTIONS) {
      expect(normalizeAppSettings({ graphMaxClusters: maxClusters }).graphMaxClusters).toBe(
        maxClusters
      );
    }
    expect(defaultGraphNodeLimit({ innerWidth: 390, hardwareConcurrency: 4, deviceMemory: 4 })).toBe(10000);
    expect(defaultGraphNodeLimit({ innerWidth: 390, hardwareConcurrency: 6 })).toBe(50000);
    expect(defaultGraphNodeLimit({ innerWidth: 1440, hardwareConcurrency: 4, deviceMemory: 4 })).toBe(50000);
    expect(defaultGraphNodeLimit({ innerWidth: 1440, hardwareConcurrency: 2, deviceMemory: 8 })).toBe(50000);
    expect(defaultGraphNodeLimit({ innerWidth: 1440, hardwareConcurrency: 4 })).toBe(100000);
    expect(defaultGraphNodeLimit({ innerWidth: 1440, hardwareConcurrency: 8 })).toBe(100000);
    expect(defaultGraphNodeLimit({ innerWidth: 1440, hardwareConcurrency: 2, deviceMemory: 2 })).toBe(10000);

    // Invalid display values fall back safely during normalization (legacy keys ignored)
    const fallbackNorm = normalizeAppSettings({
      graphMaxDistance: 99,
      graphNodeLimit: 777,
      graphMaxClusters: 42,
      graphDirection: "mutual",
      graphColorMode: "invalid" as unknown as "clusters",
    } as Record<string, unknown>);
    expect(fallbackNorm.graphMaxDistance).toBe(INFINITE_GRAPH_DISTANCE);
    expect(fallbackNorm.graphNodeLimit).toBeNull();
    expect(fallbackNorm.graphMaxClusters).toBe(DEFAULT_GRAPH_MAX_CLUSTERS);
    expect(fallbackNorm.graphColorMode).toBe("clusters");
    expect("graphDirection" in fallbackNorm).toBe(false);

    settingsStore.addRelay("relay.custom.test");
    expect(settingsStore.getActiveRelays()).toContain("wss://relay.custom.test");

    settingsStore.toggleRelay("wss://relay.custom.test");
    expect(settingsStore.getActiveRelays()).not.toContain("wss://relay.custom.test");
    expect(settingsStore.getState().relays).toContain("wss://relay.custom.test");

    settingsStore.removeRelay("wss://relay.custom.test");
    expect(settingsStore.getState().relays).not.toContain("wss://relay.custom.test");

    settingsStore.update({ enableP2P: false, refreshProfiles: false });
    expect(settingsStore.getState().enableP2P).toBe(false);
    expect(settingsStore.getState().refreshProfiles).toBe(false);

    const normalized = normalizeAppSettings({
      relays: ["wss://a.example", "wss://a.example/"],
      disabledRelays: ["wss://a.example", "wss://missing.example"],
      enableP2P: false,
    });
    expect(normalized.relays).toEqual(["wss://a.example"]);
    expect(normalized.disabledRelays).toEqual(["wss://a.example"]);
    expect(normalized.enableP2P).toBe(false);

    settingsStore.resetAll();
  });
});

describe("CompactSocialGraph infinite degree, 5+ bucket, and top profiles", () => {
  it("supports 5+ distance bucket, infinite maxDistance (excluding outside-follow-graph users), and top rankings", () => {
    // Build a chain root(1) -> 2 -> 3 -> 4 -> 5 -> 6 -> 7 plus disconnected island 8 -> 9
    const g = CompactSocialGraph.empty(pk(1));
    const ts = 1_700_000_000;
    g.applyEvent({ kind: 3, pubkey: pk(1), created_at: ts, tags: [["p", pk(2)]] });
    g.applyEvent({ kind: 3, pubkey: pk(2), created_at: ts, tags: [["p", pk(3)]] });
    g.applyEvent({ kind: 3, pubkey: pk(3), created_at: ts, tags: [["p", pk(4)]] });
    g.applyEvent({ kind: 3, pubkey: pk(4), created_at: ts, tags: [["p", pk(5)]] });
    g.applyEvent({ kind: 3, pubkey: pk(5), created_at: ts, tags: [["p", pk(6)]] });
    g.applyEvent({ kind: 3, pubkey: pk(6), created_at: ts, tags: [["p", pk(7)]] });
    // Disconnected island
    g.applyEvent({ kind: 3, pubkey: pk(8), created_at: ts, tags: [["p", pk(9)]] });
    // Mute on pk(9) from pk(8)
    g.applyEvent({ kind: 10000, pubkey: pk(8), created_at: ts, tags: [["p", pk(9)]] });

    // Distance 5+ collects both pk(6) (distance 5) and pk(7) (distance 6)
    const fivePlus = Array.from(g.getDistanceUserIds(5, 0, true)).map((id) => g.strOf(id));
    expect(fivePlus).toHaveLength(2);
    expect(fivePlus).toContain(pk(6));
    expect(fivePlus).toContain(pk(7));

    // Infinite maxDistance (1000) includes 5+ and 6+ reachable users, but excludes disconnected
    // ("outside follow graph") users even with unlimited nodeLimit or focusPubKey.
    const infSub = g.extractVisualSubgraph({
      maxDistance: 1000,
      nodeLimit: 0,
      focusPubKey: pk(8),
    });
    expect(infSub.pubKeys).toContain(pk(6));
    expect(infSub.pubKeys).toContain(pk(7));
    expect(infSub.pubKeys).not.toContain(pk(8));
    expect(infSub.pubKeys).not.toContain(pk(9));
    expect(infSub.focusIndex).toBe(-1);
    for (let i = 0; i < infSub.distances.length; i++) {
      expect(infSub.distances[i]).toBeLessThan(255);
    }

    // Following pubkeys helper & top ranked helpers & mute relations
    expect(g.getFollowingPubKeys(pk(1))).toEqual([pk(2)]);
    const topMuted = g.getTopRankedIds("muted", 5).map((r) => ({ pk: g.strOf(r.id), count: r.count }));
    expect(topMuted).toEqual([{ pk: pk(9), count: 1 }]);
    expect(Array.from(g.getSortedRelationIds(pk(8), "muted")).map((id) => g.strOf(id))).toEqual([pk(9)]);
    expect(Array.from(g.getSortedRelationIds(pk(9), "mutedBy")).map((id) => g.strOf(id))).toEqual([pk(8)]);

    // Overmuted toggle hides overmuted users by default and reveals them when enabled
    g.applyEvent({ kind: 3, pubkey: pk(2), created_at: ts + 1, tags: [["p", pk(3)], ["p", pk(10)]] });
    g.applyEvent({ kind: 10000, pubkey: pk(1), created_at: ts + 1, tags: [["p", pk(10)]] });
    expect(g.isOvermuted(pk(10))).toBe(true);
    expect(g.getIncludeOvermuted()).toBe(false);
    expect(Array.from(g.getSortedRelationIds(pk(2), "following")).map((id) => g.strOf(id))).not.toContain(pk(10));
    expect(
      g.extractVisualSubgraph({ maxDistance: 4, nodeLimit: 50 }).pubKeys
    ).not.toContain(pk(10));

    expect(g.setIncludeOvermuted(true)).toBe(true);
    expect(Array.from(g.getSortedRelationIds(pk(2), "following")).map((id) => g.strOf(id))).toContain(pk(10));
    expect(
      g.extractVisualSubgraph({ maxDistance: 4, nodeLimit: 50 }).pubKeys
    ).toContain(pk(10));
    expect(
      g.extractVisualSubgraph({ maxDistance: 4, nodeLimit: 50 }).overmutedPubKeys
    ).toEqual([]);

    // Unreachable users (distance -1 internally) sort AFTER reachable users in getSortedRelationIds
    g.applyEvent({ kind: 3, pubkey: pk(9), created_at: ts + 2, tags: [["p", pk(2)]] });
    const followersOf2 = Array.from(g.getSortedRelationIds(pk(2), "followers")).map((id) => g.strOf(id));
    expect(followersOf2[0]).toBe(pk(1)); // distance 0 first
    expect(followersOf2[followersOf2.length - 1]).toBe(pk(9)); // unreachable last
  });
});

describe("planIncrementalGraphPatch", () => {
  it("pins unchanged nodes, seeds added nodes near neighbors, and tracks removed nodes & edge diffs", () => {
    const prevData = {
      nodeCount: 4,
      rootIndex: 0,
      pubKeys: [pk(1), pk(2), pk(3), pk(4)],
      edgeCount: 3,
      edges: Uint32Array.from([0, 1, 1, 2, 0, 3]),
    };
    const prevPositions = Float32Array.from([
      0, 0, 0, // pk(1)
      100, 20, 0, // pk(2)
      150, 80, 0, // pk(3)
      -90, 40, 0, // pk(4) -> will be removed
    ]);
    const prevClusters = Uint16Array.from([0, 2, 2, 1]);

    // Remove pk(4), add pk(5) linked to pk(2), add edge pk(1)->pk(3), remove edge pk(2)->pk(3)
    const nextData = {
      nodeCount: 4,
      rootIndex: 0,
      pubKeys: [pk(1), pk(2), pk(3), pk(5)],
      edgeCount: 3,
      edges: Uint32Array.from([0, 1, 0, 2, 1, 3]),
    };

    const plan = planIncrementalGraphPatch(prevData, prevPositions, prevClusters, 3, nextData, false);
    expect(plan).not.toBeNull();
    if (!plan) return;

    // Unchanged nodes (0, 1, 2) stay pinned at their exact previous coordinates & clusters
    expect(Array.from(plan.pinnedMask)).toEqual([1, 1, 1, 0]);
    expect(plan.hasUnpinned).toBe(true);
    expect(plan.seedPositions[3]).toBe(100);
    expect(plan.seedPositions[4]).toBe(20);
    expect(plan.clusterIds[1]).toBe(2);

    // Added node pk(5) (index 3) inherits pk(2)'s cluster and starts near (100, 20)
    expect(plan.addedIndices).toEqual([3]);
    expect(plan.clusterIds[3]).toBe(2);
    expect(Math.hypot(plan.seedPositions[9] - 100, plan.seedPositions[10] - 20)).toBeLessThan(50);

    // Removed node pk(4) dissolves from its previous world position (-90, 40, 0)
    expect(plan.removedPositions).toEqual([{ x: -90, y: 40, z: 0 }]);

    // Edge diffs detect added (0,2) & (1,3) and removed (1,2)
    expect(plan.addedEdges).toContainEqual([0, 2]);
    expect(plan.addedEdges).toContainEqual([1, 3]);
    expect(plan.removedEdges).toContainEqual([1, 2]);

    // Different root falls back cleanly to full fresh layout
    const diffRoot = { ...nextData, pubKeys: [pk(99), pk(2), pk(3), pk(5)] };
    expect(planIncrementalGraphPatch(prevData, prevPositions, prevClusters, 3, diffRoot, false)).toBeNull();
  });

  it("refuses to patch uninitialized zero positions, missing clusters, or non-finite coordinates", () => {
    const prevData = {
      nodeCount: 4,
      rootIndex: 0,
      pubKeys: [pk(1), pk(2), pk(3), pk(4)],
      edgeCount: 3,
      edges: Uint32Array.from([0, 1, 1, 2, 0, 3]),
    };
    const nextData = {
      nodeCount: 4,
      rootIndex: 0,
      pubKeys: [pk(1), pk(2), pk(3), pk(5)],
      edgeCount: 3,
      edges: Uint32Array.from([0, 1, 0, 2, 1, 3]),
    };
    const prevClusters = Uint16Array.from([0, 2, 2, 1]);

    // All-zero buffer from initial setGraph before layoutWorker emits settled positions
    const allZeros = new Float32Array(4 * 3);
    expect(hasValidLayoutPositions(allZeros, 4, 0, false)).toBe(false);
    expect(planIncrementalGraphPatch(prevData, allZeros, prevClusters, 3, nextData, false)).toBeNull();

    // Mostly collapsed positions (only 1 of 3 non-root nodes non-zero)
    const sparse = Float32Array.from([0, 0, 0, 40, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(hasValidLayoutPositions(sparse, 4, 0, false)).toBe(false);
    expect(planIncrementalGraphPatch(prevData, sparse, prevClusters, 3, nextData, false)).toBeNull();

    // Missing cluster assignments before layoutWorker emits clusters
    const validPos = Float32Array.from([0, 0, 0, 100, 20, 0, 150, 80, 0, -90, 40, 0]);
    expect(hasValidLayoutPositions(validPos, 4, 0, false)).toBe(true);
    expect(planIncrementalGraphPatch(prevData, validPos, prevClusters, 0, nextData, false)).toBeNull();

    // Non-finite coordinates
    const withNaN = Float32Array.from([0, 0, 0, Number.NaN, 20, 0, 150, 80, 0, -90, 40, 0]);
    expect(hasValidLayoutPositions(withNaN, 4, 0, false)).toBe(false);
    expect(planIncrementalGraphPatch(prevData, withNaN, prevClusters, 3, nextData, false)).toBeNull();

    // Single-node root-only graph at origin is valid
    expect(hasValidLayoutPositions(Float32Array.from([0, 0, 0]), 1, 0, false)).toBe(true);
  });
});

describe("hoverHighlight channel", () => {
  it("notifies subscribers and prevents stale mouseleave from clearing a newer hover", () => {
    const events: Array<string | null> = [];
    const unsub = subscribeHoveredGraphUser((v) => events.push(v));
    try {
      setHoveredGraphUser(pk(10).toUpperCase());
      expect(getHoveredGraphUser()).toBe(pk(10));
      setHoveredGraphUser(pk(11));
      // Stale mouseleave from pk(10) must NOT wipe active hover pk(11)
      clearHoveredGraphUser(pk(10));
      expect(getHoveredGraphUser()).toBe(pk(11));
      clearHoveredGraphUser(pk(11));
      expect(getHoveredGraphUser()).toBeNull();
      expect(events).toEqual([pk(10), pk(11), null]);
    } finally {
      unsub();
      clearHoveredGraphUser();
    }
  });
});

describe("computeCameraZoomBounds", () => {
  it("scales 2D/3D zoom-out limits and far clip planes generously for large graphs and wide extents", () => {
    const medium = computeCameraZoomBounds({
      nodeCount: 25_000,
      graphHalfWidth: 1200,
      graphHalfHeight: 900,
      graphRadius: 1500,
      aspect: 16 / 9,
    });
    expect(medium.overviewDistance).toBeGreaterThanOrEqual(2000);
    expect(medium.max2DDistance).toBeGreaterThanOrEqual(medium.overviewDistance * 4);
    expect(medium.max3DRadius).toBeGreaterThanOrEqual(medium.overviewDistance * 5);
    expect(medium.perspectiveFar).toBeGreaterThan(medium.max3DRadius * 2);

    // Large 120k/363k graph whose extent far exceeds the old hardcoded 3400 / 4200 clamps
    const huge = computeCameraZoomBounds({
      nodeCount: 363_000,
      graphHalfWidth: 4800,
      graphHalfHeight: 4200,
      graphRadius: 6200,
      aspect: 1.5,
    });
    expect(huge.overviewDistance).toBeGreaterThan(9_000);
    expect(huge.max2DDistance).toBeGreaterThan(45_000);
    expect(huge.max3DRadius).toBeGreaterThan(55_000);
    expect(huge.perspectiveFar).toBeGreaterThan(huge.max3DRadius * 2 + 6200);

    // Narrow portrait mobile viewport still fits full graph width cleanly
    const portrait = computeCameraZoomBounds({
      nodeCount: 25_000,
      graphHalfWidth: 1600,
      graphHalfHeight: 1200,
      graphRadius: 2000,
      aspect: 0.5,
    });
    const halfH = portrait.overviewDistance * 0.52;
    const halfW = halfH * 0.5;
    expect(halfW).toBeGreaterThanOrEqual(1600 * 1.15);
    expect(portrait.max2DDistance).toBeGreaterThan(portrait.overviewDistance * 4);
  });
});

describe("noteParser", () => {
  it("extracts image/video media, nostr mentions, links, hashtags, replies, and relative timestamps", () => {
    const pub = pk(42);
    const npub = nip19.npubEncode(pub);
    const parsed = parseNoteContent(
      `Hello nostr:${npub}! Check https://stack.iris.to, #nostr\nhttps://cdn.example.com/pic.jpg`
    );
    expect(parsed.media).toEqual([{ kind: "image", url: "https://cdn.example.com/pic.jpg" }]);
    expect(parsed.segments.some((s) => s.type === "mention" && s.pubkey === pub)).toBe(true);
    expect(parsed.segments.some((s) => s.type === "link" && s.url === "https://stack.iris.to")).toBe(true);
    expect(parsed.segments.some((s) => s.type === "hashtag" && s.tag === "nostr")).toBe(true);

    expect(isReplyEvent([["e", pk(1)]])).toBe(true);
    expect(isReplyEvent([["e", pk(1), "", "mention"]])).toBe(false);
    expect(formatRelativeNoteTime(1_000, 1_020)).toBe("now");
    expect(formatRelativeNoteTime(1_000, 1_300)).toBe("5m");
    expect(formatRelativeNoteTime(1_000, 8_200)).toBe("2h");
  });

  it("extracts imeta media, referenced event IDs, and embedded repost events", () => {
    const imeta = extractImetaMedia([
      ["imeta", "url https://cdn.example.com/photo", "m image/webp"],
      ["imeta", "url https://cdn.example.com/clip.mp4", "m video/mp4"],
      ["imeta", "url https://cdn.example.com/photo", "m image/webp"], // duplicate
    ]);
    expect(imeta).toEqual([
      { kind: "image", url: "https://cdn.example.com/photo" },
      { kind: "video", url: "https://cdn.example.com/clip.mp4" },
    ]);
    expect(
      mergeNoteMedia([{ kind: "image", url: "https://cdn.example.com/photo" }], imeta)
    ).toHaveLength(2);
    expect(eventHasMedia({ content: "just text" })).toBe(false);
    expect(
      eventHasMedia({
        content: "caption",
        tags: [["imeta", "url https://cdn.example.com/p.jpg", "m image/jpeg"]],
      })
    ).toBe(true);

    // Last valid 64-hex `e` tag wins per NIP-25
    expect(
      extractReferencedEventId([
        ["e", pk(1)],
        ["p", pk(2)],
        ["e", pk(3)],
      ])
    ).toBe(pk(3));
    expect(extractReferencedEventId([["p", pk(2)]])).toBeNull();

    // Valid kind 6 embedded repost JSON
    const inner = {
      id: pk(9).toUpperCase(),
      pubkey: pk(7).toUpperCase(),
      kind: 1,
      created_at: 1_700_000_123,
      content: "Embedded post!",
      tags: [["t", "nostr"]],
      sig: "00".repeat(64),
    };
    expect(extractEmbeddedRepostEvent({ kind: 6, content: JSON.stringify(inner) })).toEqual({
      ...inner,
      id: pk(9),
      pubkey: pk(7),
    });
    expect(extractEmbeddedRepostEvent({ kind: 6, content: "" })).toBeNull();
    expect(extractEmbeddedRepostEvent({ kind: 1, content: JSON.stringify(inner) })).toBeNull();
    expect(extractEmbeddedRepostEvent({ kind: 6, content: '{"bad":true}' })).toBeNull();
  });

  it("summarizes replies, reposts, reactions, zaps, and builds NIP-10/18/25 drafts", () => {
    const noteId = pk(100);
    const parentId = pk(99);
    const alice = pk(10);
    const bob = pk(11);
    const carol = pk(12);

    expect(
      getDirectReplyTargetId([
        ["e", parentId, "", "root"],
        ["e", noteId, "", "reply"],
      ])
    ).toBe(noteId);
    expect(getDirectReplyTargetId([["e", noteId, "", "root"]])).toBe(noteId);
    expect(getDirectReplyTargetId([["e", noteId, "", "mention"]])).toBeNull();
    expect(
      getThreadRootEventId([
        ["e", parentId, "", "root"],
        ["e", noteId, "", "reply"],
      ])
    ).toBe(parentId);

    expect(parseBolt11Sats("lnbc210n1pvjluezpp5qqq")).toBe(21);
    expect(parseBolt11Sats("lnbc15u1pvjluezpp5qqq")).toBe(1500);
    expect(parseBolt11Sats("lnbc2m1pvjluezpp5qqq")).toBe(200_000);
    expect(parseBolt11Sats("invalid")).toBe(0);
    expect(formatCompactStat(0)).toBe("0");
    expect(formatCompactStat(42)).toBe("42");

    const summary = summarizeNoteEngagements(
      [noteId],
      [
        // Direct reply to noteId
        {
          id: pk(201),
          pubkey: bob,
          kind: 1,
          created_at: 200,
          content: "Nice!",
          tags: [["e", noteId, "", "root"]],
          sig: "",
        },
        // Nested reply to pk(201) (must NOT count as direct reply to noteId)
        {
          id: pk(202),
          pubkey: carol,
          kind: 1,
          created_at: 210,
          content: "Agreed",
          tags: [
            ["e", noteId, "", "root"],
            ["e", pk(201), "", "reply"],
          ],
          sig: "",
        },
        // Two reactions from alice (newest wins) + negative reaction from carol (ignored)
        {
          id: pk(203),
          pubkey: alice,
          kind: 7,
          created_at: 220,
          content: "+",
          tags: [["e", noteId]],
          sig: "",
        },
        {
          id: pk(204),
          pubkey: alice,
          kind: 7,
          created_at: 230,
          content: "🔥",
          tags: [["e", noteId]],
          sig: "",
        },
        {
          id: pk(205),
          pubkey: carol,
          kind: 7,
          created_at: 235,
          content: "-",
          tags: [["e", noteId]],
          sig: "",
        },
        // Repost from alice + duplicate repost from alice (deduped)
        {
          id: pk(206),
          pubkey: alice,
          kind: 6,
          created_at: 240,
          content: "",
          tags: [["e", noteId]],
          sig: "",
        },
        {
          id: pk(207),
          pubkey: alice,
          kind: 6,
          created_at: 245,
          content: "",
          tags: [["e", noteId]],
          sig: "",
        },
        // Zap receipt for 21 sats from alice
        {
          id: pk(208),
          pubkey: carol,
          kind: 9735,
          created_at: 250,
          content: "",
          tags: [
            ["e", noteId],
            ["P", alice],
            ["bolt11", "lnbc210n1pvjluezpp5qqq"],
          ],
          sig: "",
        },
      ],
      alice
    ).get(noteId)!;

    expect(summary.replyCount).toBe(1);
    expect(summary.replyEvents.map((e) => e.id)).toEqual([pk(201)]);
    expect(summary.reactionCount).toBe(1);
    expect(summary.viewerReacted).toBe(true);
    expect(summary.viewerReactionContent).toBe("🔥");
    expect(summary.repostCount).toBe(1);
    expect(summary.viewerReposted).toBe(true);
    expect(summary.zapCount).toBe(1);
    expect(summary.zapSats).toBe(21);
    expect(summary.viewerZapped).toBe(true);

    // Merging an optimistic reply increments replyCount and preserves existing stats
    const merged = mergeNoteEngagement(summary, {
      ...summary,
      replyCount: 1,
      replyEvents: [
        {
          id: pk(299),
          pubkey: alice,
          kind: 1,
          created_at: 300,
          content: "Thanks!",
          tags: [["e", noteId, "", "root"]],
          sig: "",
        },
      ],
    });
    expect(merged.replyCount).toBe(2);
    expect(merged.replyEvents[0].id).toBe(pk(299));

    // Draft builders
    const reactionDraft = buildReactionEventDraft({ id: noteId, pubkey: bob, kind: 1 }, "+", 500);
    expect(reactionDraft).toEqual({
      kind: 7,
      created_at: 500,
      tags: [
        ["e", noteId],
        ["p", bob],
        ["k", "1"],
      ],
      content: "+",
    });

    const targetEv = {
      id: noteId,
      pubkey: bob,
      kind: 1,
      created_at: 100,
      content: "Original",
      tags: [["e", parentId, "", "root"]],
      sig: "00".repeat(64),
    };
    const repostDraft = buildRepostEventDraft(targetEv, 501);
    expect(repostDraft.kind).toBe(6);
    expect(repostDraft.tags).toEqual([
      ["e", noteId],
      ["p", bob],
    ]);
    expect(JSON.parse(repostDraft.content).id).toBe(noteId);

    const replyDraft = buildReplyEventDraft(targetEv, "Hello!", alice, 502);
    expect(replyDraft.kind).toBe(1);
    expect(replyDraft.tags).toEqual([
      ["e", parentId, "", "root"],
      ["e", noteId, "", "reply"],
      ["p", bob],
    ]);
    expect(replyDraft.content).toBe("Hello!");

    // Bidirectional "You" tab interaction matching
    expect(
      isProfileInteractionEvent({ kind: 1, pubkey: bob, tags: [["p", alice]] }, bob, alice)
    ).toBe(true);
    expect(
      isProfileInteractionEvent({ kind: 7, pubkey: alice, tags: [["p", bob]] }, bob, alice)
    ).toBe(true);
    expect(
      isProfileInteractionEvent({ kind: 1, pubkey: carol, tags: [["p", alice]] }, bob, alice)
    ).toBe(false);
    expect(
      isProfileInteractionEvent({ kind: 1, pubkey: bob, tags: [["p", bob]] }, bob, bob)
    ).toBe(false);
  });
});

describe("LiveWhisperThrottle", () => {
  it("throttles rapid per-author bursts, consecutive repeats, per-minute floods, and global spikes", () => {
    const throttle = new LiveWhisperThrottle({
      authorCooldownMs: 10_000,
      authorWindowMs: 60_000,
      maxPerAuthorInWindow: 3,
      maxConsecutivePerAuthor: 2,
      consecutiveResetMs: 45_000,
      globalMinIntervalMs: 350,
    });
    const alice = pk(1);
    const bob = pk(2);
    const carol = pk(3);

    // First event allowed; rapid repeat from same author suppressed within 10s cooldown
    expect(throttle.allow(alice, 1_000)).toBe(true);
    expect(throttle.allow(alice, 1_500)).toBe(false);
    expect(throttle.allow(alice, 10_999)).toBe(false);

    // Different author suppressed within 350ms global burst interval, allowed right after
    expect(throttle.allow(bob, 1_200)).toBe(false);
    expect(throttle.allow(bob, 1_400)).toBe(true);

    // Consecutive-row cap: at most 2 consecutive rows from the same author within 45s
    expect(throttle.allow(bob, 12_000)).toBe(true); // 2nd consecutive from bob
    expect(throttle.allow(bob, 23_000)).toBe(false); // 3rd consecutive blocked

    // Interleaved author resets consecutive streak, then bob can emit his 3rd in 60s window
    expect(throttle.allow(carol, 24_000)).toBe(true);
    expect(throttle.allow(bob, 25_000)).toBe(true); // 3rd from bob in 60s window

    // 4th from bob within 60s window is blocked even after cooldown + interleaving
    expect(throttle.allow(carol, 36_000)).toBe(true);
    expect(throttle.allow(bob, 37_000)).toBe(false);

    // Once the first bob timestamp expires (> 60s after 1_400), bob is allowed again
    expect(throttle.allow(bob, 62_000)).toBe(true);

    // Quiet gap >= 45s relaxes consecutive cap so a quiet feed never stalls forever
    expect(throttle.allow(bob, 73_000)).toBe(true); // 2nd consecutive
    expect(throttle.allow(bob, 120_000)).toBe(true); // 47s quiet gap resets streak

    // Local composer posts always record into throttle state and reset clears all history
    throttle.reset();
    throttle.recordAccepted(alice, 200_000);
    expect(throttle.allow(alice, 201_000)).toBe(false);
    expect(throttle.allow(bob, 200_500)).toBe(true);

    // High-signal follow/unfollow/mute diffs bypass global interval and same-author cooldown
    // so they are never dropped after unrelated likes or a user's own reaction seconds earlier,
    // while still respecting per-author burst caps.
    throttle.reset();
    expect(throttle.allow(alice, 300_000)).toBe(true);
    expect(
      throttle.allow(bob, 300_050, { bypassGlobal: true, bypassAuthorCooldown: true })
    ).toBe(true);
    expect(
      throttle.allow(alice, 302_000, { bypassGlobal: true, bypassAuthorCooldown: true })
    ).toBe(true);
    expect(
      throttle.allow(alice, 302_100, { bypassGlobal: true, bypassAuthorCooldown: true })
    ).toBe(true);
    // 4th event from alice within 60s window is still blocked
    expect(
      throttle.allow(alice, 302_200, { bypassGlobal: true, bypassAuthorCooldown: true })
    ).toBe(false);
  });
});

describe("CompactSocialGraph list diffs & NIP-30 custom emoji reactions", () => {
  it("reports single-user follow/unfollow/mute/unmute diffs only when previous list existed and exactly 1 user changed", () => {
    const g = CompactSocialGraph.empty(pk(1));
    const alice = pk(2);
    const bob = pk(3);
    const carol = pk(4);
    const dave = pk(5);

    // First-ever follow list for alice (no prior list) -> no single-target attribution
    const first = g.applyEventsWithDiffs([
      { kind: 3, pubkey: alice, created_at: 100, tags: [["p", bob]] },
    ]);
    expect(first.changed).toBe(true);
    expect(first.diffs).toEqual([{ kind: 3, pubkey: alice, created_at: 100 }]);

    // Adding exactly 1 person (carol) -> "followed" carol
    const followed = g.applyEventsWithDiffs([
      { kind: 3, pubkey: alice, created_at: 101, tags: [["p", bob], ["p", carol]] },
    ]);
    expect(followed.diffs).toEqual([
      { kind: 3, pubkey: alice, created_at: 101, action: "followed", targetPubKey: carol },
    ]);

    // Removing exactly 1 person (bob) -> "unfollowed" bob
    const unfollowed = g.applyEventsWithDiffs([
      { kind: 3, pubkey: alice, created_at: 102, tags: [["p", carol]] },
    ]);
    expect(unfollowed.diffs).toEqual([
      { kind: 3, pubkey: alice, created_at: 102, action: "unfollowed", targetPubKey: bob },
    ]);

    // Changing > 1 person (adding bob + dave at once) -> generic update (could be stale prior list)
    const multi = g.applyEventsWithDiffs([
      { kind: 3, pubkey: alice, created_at: 103, tags: [["p", carol], ["p", bob], ["p", dave]] },
    ]);
    expect(multi.diffs).toEqual([{ kind: 3, pubkey: alice, created_at: 103 }]);

    // Mute list: seed prior list -> mute 1 person -> unmute 1 person
    const firstMute = g.applyEventsWithDiffs([
      { kind: 10000, pubkey: alice, created_at: 200, tags: [] },
    ]);
    expect(firstMute.diffs).toEqual([{ kind: 10000, pubkey: alice, created_at: 200 }]);

    const muted = g.applyEventsWithDiffs([
      { kind: 10000, pubkey: alice, created_at: 201, tags: [["p", dave]] },
    ]);
    expect(muted.diffs).toEqual([
      { kind: 10000, pubkey: alice, created_at: 201, action: "muted", targetPubKey: dave },
    ]);

    const unmuted = g.applyEventsWithDiffs([
      { kind: 10000, pubkey: alice, created_at: 202, tags: [] },
    ]);
    expect(unmuted.diffs).toEqual([
      { kind: 10000, pubkey: alice, created_at: 202, action: "unmuted", targetPubKey: dave },
    ]);
  });

  it("extracts default likes, actual unicode/multi-codepoint/text reactions, and NIP-30 custom emoji images", () => {
    expect(extractReactionDisplay("+")).toEqual({ kind: "default-like" });
    expect(extractReactionDisplay("")).toEqual({ kind: "default-like" });
    expect(extractReactionDisplay("🔥")).toEqual({ kind: "text", text: "🔥" });
    expect(extractReactionDisplay("🤦🏽‍♂️")).toEqual({ kind: "text", text: "🤦🏽‍♂️" });
    expect(extractReactionDisplay("GM")).toEqual({ kind: "text", text: "GM" });
    expect(
      extractReactionDisplay(":pepe_clap:", [
        ["emoji", "pepe_clap", "https://cdn.example.com/pepe.webp"],
      ])
    ).toEqual({
      kind: "custom-emoji",
      shortcode: "pepe_clap",
      url: "https://cdn.example.com/pepe.webp",
    });
    // Unsafe URLs (e.g. javascript:) are rejected and fall back safely to text
    expect(
      extractReactionDisplay(":bad:", [["emoji", "bad", "javascript:alert(1)"]])
    ).toEqual({ kind: "text", text: ":bad:" });

    // Inline NIP-30 custom emojis inside note text
    const parsed = parseNoteContent("gm :nostr_ostrich: friends", [
      ["emoji", "nostr_ostrich", "https://cdn.example.com/ostrich.png"],
    ]);
    expect(parsed.segments).toEqual([
      { type: "text", text: "gm " },
      {
        type: "custom-emoji",
        shortcode: "nostr_ostrich",
        url: "https://cdn.example.com/ostrich.png",
      },
      { type: "text", text: " friends" },
    ]);

    // Reaction draft preserves NIP-30 emoji tag
    const customDraft = buildReactionEventDraft(
      { id: pk(10), pubkey: pk(11), kind: 1 },
      ":pepe:",
      999,
      ["emoji", "pepe", "https://cdn.example.com/pepe.webp"]
    );
    expect(customDraft.content).toBe(":pepe:");
    expect(customDraft.tags).toContainEqual(["emoji", "pepe", "https://cdn.example.com/pepe.webp"]);

    // summarizeNoteEngagements captures viewer NIP-30 custom emoji URL & shortcode
    const eng = summarizeNoteEngagements(
      [pk(50)],
      [
        {
          id: pk(51),
          pubkey: pk(11),
          kind: 7,
          created_at: 300,
          content: ":shaka:",
          tags: [
            ["e", pk(50)],
            ["emoji", "shaka", "https://cdn.example.com/shaka.png"],
          ],
          sig: "",
        },
      ],
      pk(11)
    ).get(pk(50))!;
    expect(eng.viewerReacted).toBe(true);
    expect(eng.viewerReactionContent).toBe(":shaka:");
    expect(eng.viewerReactionShortcode).toBe("shaka");
    expect(eng.viewerReactionEmojiUrl).toBe("https://cdn.example.com/shaka.png");
  });
});

describe("MediaModal carousel helpers", () => {
  it("wraps negative and overflow indices cleanly and builds active-first neighbor slides with unique keys", () => {
    expect(wrapMediaIndex(0, 0)).toBe(0);
    expect(wrapMediaIndex(-1, 3)).toBe(2);
    expect(wrapMediaIndex(4, 3)).toBe(1);
    expect(wrapMediaIndex(-4, 3)).toBe(2);

    const single = [{ kind: "image" as const, url: "https://example.com/a.jpg" }];
    expect(buildMediaModalSlides(0, single)).toHaveLength(1);
    expect(buildMediaModalSlides(0, single)[0]?.position).toBe(0);

    // 2-item loop: both neighbors resolve to the same URL, so keys must remain distinct
    const pair = [
      { kind: "image" as const, url: "https://example.com/a.jpg" },
      { kind: "video" as const, url: "https://example.com/b.mp4" },
    ];
    const pairSlides = buildMediaModalSlides(0, pair);
    expect(pairSlides.map((s) => s.position)).toEqual([0, -1, 1]);
    expect(pairSlides.map((s) => s.index)).toEqual([0, 1, 1]);
    expect(new Set(pairSlides.map((s) => s.key)).size).toBe(3);

    // 3-item carousel keeps active slide first in DOM order
    const triple = [
      { kind: "image" as const, url: "https://example.com/a.jpg" },
      { kind: "image" as const, url: "https://example.com/b.jpg" },
      { kind: "video" as const, url: "https://example.com/c.mp4" },
    ];
    const tripleSlides = buildMediaModalSlides(0, triple);
    expect(tripleSlides.map((s) => [s.position, s.index])).toEqual([
      [0, 0],
      [-1, 2],
      [1, 1],
    ]);
  });
});

describe("Social-graph engagement filtering & DistancePill", () => {
  it("CompactSocialGraph.isInSocialGraph excludes unconnected, muted, overmuted, and beyond-maxDistance users", () => {
    const root = pk(1);
    const friend = pk(2);
    const fof = pk(3);
    const muted = pk(4);
    const stranger = pk(5);
    const g = CompactSocialGraph.empty(root);
    g.applyEvents([
      { kind: 3, pubkey: root, created_at: 100, tags: [["p", friend]] },
      { kind: 3, pubkey: friend, created_at: 101, tags: [["p", fof]] },
      { kind: 10000, pubkey: root, created_at: 102, tags: [["p", muted]] },
    ]);

    expect(g.isInSocialGraph(root)).toBe(true);
    expect(g.isInSocialGraph(friend)).toBe(true);
    expect(g.isInSocialGraph(fof)).toBe(true);
    expect(g.isInSocialGraph(fof, 1)).toBe(false);
    expect(g.isInSocialGraph(muted)).toBe(false);
    expect(g.isInSocialGraph(stranger)).toBe(false);

    // Enabling includeOvermuted allows muted users when explicitly opted in, never strangers
    g.setIncludeOvermuted(true);
    expect(g.isInSocialGraph(stranger)).toBe(false);
  });

  it("summarizeNoteEngagements drops spam replies, reactions, reposts, and zaps from outside the social graph", () => {
    const noteId = pk(90);
    const trusted = pk(10);
    const spammer = pk(11);
    const viewer = pk(12);
    const lnurlProvider = pk(99);
    const allowed = new Set([trusted]);

    const rawEvents = [
      {
        id: pk(101),
        pubkey: trusted,
        kind: 1,
        created_at: 100,
        content: "Great point!",
        tags: [["e", noteId, "", "root"]],
        sig: "",
      },
      {
        id: pk(102),
        pubkey: spammer,
        kind: 1,
        created_at: 101,
        content: "FREE ETH GIVEAWAY click here",
        tags: [["e", noteId, "", "root"]],
        sig: "",
      },
      {
        id: pk(103),
        pubkey: trusted,
        kind: 7,
        created_at: 102,
        content: "🔥",
        tags: [["e", noteId]],
        sig: "",
      },
      {
        id: pk(104),
        pubkey: spammer,
        kind: 7,
        created_at: 103,
        content: "+",
        tags: [["e", noteId]],
        sig: "",
      },
      {
        id: pk(105),
        pubkey: spammer,
        kind: 6,
        created_at: 104,
        content: "",
        tags: [["e", noteId]],
        sig: "",
      },
      {
        id: pk(106),
        pubkey: viewer,
        kind: 7,
        created_at: 105,
        content: "🤙",
        tags: [["e", noteId]],
        sig: "",
      },
      {
        id: pk(107),
        pubkey: lnurlProvider,
        kind: 9735,
        created_at: 106,
        content: "",
        tags: [
          ["e", noteId],
          ["P", spammer],
          ["bolt11", "lnbc100n1p0test"],
        ],
        sig: "",
      },
      {
        id: pk(108),
        pubkey: lnurlProvider,
        kind: 9735,
        created_at: 107,
        content: "",
        tags: [
          ["e", noteId],
          ["P", trusted],
          ["bolt11", "lnbc100n1p0trusted"],
        ],
        sig: "",
      },
    ];

    expect(extractEngagementActorPubkey(rawEvents[6])).toBe(spammer);
    expect(extractEngagementActorPubkey(rawEvents[7])).toBe(trusted);

    const summary = summarizeNoteEngagements(
      [noteId],
      rawEvents,
      viewer,
      (pkHex) => allowed.has(pkHex)
    ).get(noteId)!;

    expect(summary.replyCount).toBe(1);
    expect(summary.replyEvents.map((e) => e.pubkey)).toEqual([trusted]);
    expect(summary.reactionCount).toBe(2); // trusted + signed-in viewer, spammer excluded
    expect(summary.reactionAuthors.sort()).toEqual([trusted, viewer].sort());
    expect(summary.viewerReacted).toBe(true);
    expect(summary.viewerReactionContent).toBe("🤙");
    expect(summary.repostCount).toBe(0);
    expect(summary.zapCount).toBe(1);
  });

  it("DistancePill uses blue/gold/gray checkmarks for 0–2°, numbers for 3°+, and hides unconnected users", () => {
    expect(shouldShowDistancePill(1000)).toBe(false);
    expect(shouldShowDistancePill(undefined)).toBe(false);
    expect(formatDistanceTooltip(1000)).not.toContain("∞");

    expect(shouldShowDistancePill(2)).toBe(true);
    expect(formatDistanceTooltip(2)).toContain("2°");

    // 0° / 1° -> blue checkmark; 2° -> gray (<=10 mutual) or gold (>10 mutual); 3°+ -> number
    expect(getSocialDistanceIndicator(0)).toEqual({
      kind: "checkmark",
      tone: "blue",
      color: SOCIAL_BADGE_COLORS.blue,
    });
    expect(getSocialDistanceIndicator(1)).toEqual({
      kind: "checkmark",
      tone: "blue",
      color: SOCIAL_BADGE_COLORS.blue,
    });
    expect(getSocialDistanceIndicator(2, 4)).toEqual({
      kind: "checkmark",
      tone: "gray",
      color: SOCIAL_BADGE_COLORS.gray,
    });
    expect(getSocialDistanceIndicator(2, 11)).toEqual({
      kind: "checkmark",
      tone: "gold",
      color: SOCIAL_BADGE_COLORS.gold,
    });
    expect(getSocialDistanceIndicator(3, 0)).toEqual({
      kind: "number",
      distance: 3,
      label: "3°",
    });

    // Profile descriptive labels for distance <= 2 (blue/gold/gray checkmark row)
    expect(formatProfileDistanceLabel(0, 0, true)).toBe("You");
    expect(formatProfileDistanceLabel(0, 0, false)).toBe("Viewing as");
    expect(formatProfileDistanceLabel(1, 0, true)).toBe("Following");
    expect(formatProfileDistanceLabel(1, 0, false)).toBe("Followed in this view");
    expect(formatProfileDistanceLabel(2, 1, true)).toBe("Followed by 1 person you follow");
    expect(formatProfileDistanceLabel(2, 14, true)).toBe("Followed by 14 people you follow");
    expect(formatProfileDistanceLabel(2, 0, true)).toBe("Followed by people you follow");
    expect(formatProfileDistanceLabel(2, 5, false)).toBe("Followed by 5 people in this view");
    expect(formatProfileDistanceLabel(3, 0, true)).toBeNull();
    expect(formatProfileDistanceLabel(1000, 0, true)).toBeNull();
    expect(getSocialDistanceIndicator(4, 0)).toEqual({
      kind: "number",
      distance: 4,
      label: "4°",
    });
    expect(getSocialDistanceIndicator(1000)).toEqual({ kind: "none" });
    expect(getSocialDistanceIndicator(undefined)).toEqual({ kind: "none" });
  });
});

describe("3D orbit pinch-zoom & two-finger pan", () => {
  it("compute3DOrbitPinchPanStep zooms toward cursor/pinch, pans 1:1 on camera plane, and clamps bounds", () => {
    const basis = { fx: 0, fy: 0, fz: -1, rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };

    // Pinching outward at screen center (factor < 1) zooms in without shifting target
    const zoomedCenter = compute3DOrbitPinchPanStep({
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 400,
      basis,
      factor: 0.75,
      dx: 0,
      dy: 0,
      ndcX: 0,
      ndcY: 0,
      width: 800,
      height: 600,
      max3DRadius: 2000,
    });
    expect(zoomedCenter.distance).toBeCloseTo(300, 5);
    expect(zoomedCenter.targetX).toBeCloseTo(0, 5);
    expect(zoomedCenter.targetY).toBeCloseTo(0, 5);

    // Zooming in toward top-right (ndcX > 0, ndcY > 0) shifts orbit target toward top-right
    const zoomedOffCenter = compute3DOrbitPinchPanStep({
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 400,
      basis,
      factor: 0.5,
      dx: 0,
      dy: 0,
      ndcX: 0.5,
      ndcY: 0.5,
      width: 800,
      height: 600,
      max3DRadius: 2000,
    });
    expect(zoomedOffCenter.distance).toBeCloseTo(200, 5);
    expect(zoomedOffCenter.targetX).toBeGreaterThan(0);
    expect(zoomedOffCenter.targetY).toBeGreaterThan(0);

    // Two-finger drag right (+dx) and down (+dy) pans orbit target left (-X) and up (+Y)
    const panned = compute3DOrbitPinchPanStep({
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 400,
      basis,
      factor: 1,
      dx: 40,
      dy: 30,
      ndcX: 0,
      ndcY: 0,
      width: 800,
      height: 600,
      max3DRadius: 2000,
    });
    expect(panned.targetX).toBeLessThan(0);
    expect(panned.targetY).toBeGreaterThan(0);
    expect(panned.distance).toBeCloseTo(400, 5);

    // Clamps extreme distance and target drift safely inside bounds
    const clamped = compute3DOrbitPinchPanStep({
      targetX: 1650,
      targetY: 0,
      targetZ: 0,
      distance: 1950,
      basis,
      factor: 2.0,
      dx: -500,
      dy: 0,
      ndcX: 0,
      ndcY: 0,
      width: 800,
      height: 600,
      max3DRadius: 2000,
    });
    expect(clamped.distance).toBeLessThanOrEqual(2000);
    expect(Math.hypot(clamped.targetX, clamped.targetY, clamped.targetZ)).toBeLessThanOrEqual(
      2000 * 0.85 + 0.01
    );
  });

  it("computeDoubleClickWorldTarget centers 2D ortho and 3D orbit targets accurately", () => {
    // 2D center click keeps target unchanged; upper-right quadrant shifts +X and +Y
    const center2d = computeDoubleClickWorldTarget({
      is3D: false,
      px: 500,
      py: 250,
      width: 1000,
      height: 500,
      targetX: 10,
      targetY: -20,
      targetZ: 0,
      distance: 1000,
      max3DRadius: 20000,
    });
    expect(center2d).toEqual({ targetX: 10, targetY: -20, targetZ: 0 });

    const topRight2d = computeDoubleClickWorldTarget({
      is3D: false,
      px: 750,
      py: 125,
      width: 1000,
      height: 500,
      targetX: 10,
      targetY: -20,
      targetZ: 0,
      distance: 1000,
      max3DRadius: 20000,
    });
    // ndcX = +0.5, ndcY = +0.5; halfH = 520, halfW = 1040 -> +520 X, +260 Y
    expect(topRight2d.targetX).toBeCloseTo(530, 4);
    expect(topRight2d.targetY).toBeCloseTo(240, 4);
    expect(topRight2d.targetZ).toBe(0);

    // 3D orbit unprojects onto camera right/up plane and clamps extreme radius
    const basis = { fx: 0, fy: 0, fz: -1, rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
    const right3d = computeDoubleClickWorldTarget({
      is3D: true,
      px: 1000,
      py: 300,
      width: 1000,
      height: 600,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 500,
      basis,
      max3DRadius: 5000,
    });
    expect(right3d.targetX).toBeGreaterThan(350);
    expect(right3d.targetY).toBeCloseTo(0, 4);
    expect(right3d.targetZ).toBeCloseTo(0, 4);

    const clamped3d = computeDoubleClickWorldTarget({
      is3D: true,
      px: 1000,
      py: 0,
      width: 1000,
      height: 600,
      targetX: 1600,
      targetY: 1600,
      targetZ: 0,
      distance: 1000,
      basis,
      max3DRadius: 2000,
    });
    expect(Math.hypot(clamped3d.targetX, clamped3d.targetY, clamped3d.targetZ)).toBeLessThanOrEqual(
      2000 * 0.85 + 0.01
    );
  });
});

describe("BlurHash decoder, NIP-92 imeta metadata, and modal placeholders", () => {
  it("validates and decodes BlurHash strings cleanly and parses imeta blurhash + dim", () => {
    const sampleHash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
    expect(isValidBlurhash(sampleHash)).toBe(true);
    expect(isValidBlurhash("too-short")).toBe(false);
    expect(isValidBlurhash("LEHV6nWB2yk8pyo0adR*")).toBe(false); // wrong length for 4x3 components

    const pixels = decodeBlurhash(sampleHash, 16, 12);
    expect(pixels).not.toBeNull();
    expect(pixels!.length).toBe(16 * 12 * 4);
    expect(pixels![3]).toBe(255); // opaque alpha
    expect(pixels!.some((v, idx) => idx % 4 !== 3 && v > 0)).toBe(true);

    expect(parseImetaDim("1200x800")).toEqual({ width: 1200, height: 800 });
    expect(parseImetaDim("invalid")).toBeNull();
    expect(resolveBlurhashPreviewDimensions(1600, 800, 32)).toEqual({ width: 32, height: 16 });
    expect(resolveBlurhashPreviewDimensions(800, 1600, 32)).toEqual({ width: 16, height: 32 });

    // Standard multi-field imeta + merge onto content URL preserves blurhash & dim
    const url = "https://cdn.example.com/photo.jpg";
    const imetaMedia = extractImetaMedia([
      ["imeta", `url ${url}`, "m image/jpeg", `blurhash ${sampleHash}`, "dim 1600x900", "alt Sunset"],
    ]);
    expect(imetaMedia).toEqual([
      { kind: "image", url, blurhash: sampleHash, width: 1600, height: 900, alt: "Sunset" },
    ]);

    const merged = mergeNoteMedia([{ kind: "image", url }], imetaMedia);
    expect(merged).toEqual([
      { kind: "image", url, blurhash: sampleHash, width: 1600, height: 900, alt: "Sunset" },
    ]);

    // Compact single-field imeta form (used by legacy clients)
    const compact = extractImetaMedia([
      ["imeta", `url ${url} m image/jpeg blurhash ${sampleHash} dim 800x600`],
    ]);
    expect(compact[0]).toMatchObject({ url, blurhash: sampleHash, width: 800, height: 600 });
  });

  it("tracks in-memory loaded thumbnails and prioritizes non-square thumbnail for modal placeholder", () => {
    clearLoadedImageThumbnails();
    const url = "https://cdn.example.com/pic.jpg";

    rememberLoadedImageThumbnail(url, {
      src: "https://imgproxy.iris.to/sq/pic.jpg",
      width: 256,
      height: 256,
      square: true,
    });
    expect(getLoadedImageThumbnail(url)?.square).toBe(true);

    // Non-square thumbnail replaces square crop and is never downgraded back
    rememberLoadedImageThumbnail(url, {
      src: "https://imgproxy.iris.to/fit/pic.jpg",
      width: 320,
      height: 200,
      square: false,
    });
    rememberLoadedImageThumbnail(url, {
      src: "https://imgproxy.iris.to/sq2/pic.jpg",
      width: 512,
      height: 512,
      square: true,
    });
    expect(getLoadedImageThumbnail(url)).toEqual({
      src: "https://imgproxy.iris.to/fit/pic.jpg",
      width: 320,
      height: 200,
      square: false,
    });

    const chosen = selectModalImagePlaceholder({ url, width: 1600, height: 1000 });
    expect(chosen).toEqual({
      src: "https://imgproxy.iris.to/fit/pic.jpg",
      kind: "thumbnail",
      aspectRatio: 1.6,
      isSquareCrop: false,
    });
    clearLoadedImageThumbnails();
  });
});

describe("Mobile bottom sheet continuous detents", () => {
  const metrics = computeMobileSheetMetrics(800); // half=368, full=688

  it("maps visible height continuously without squishing below half and rubber-bands above full", () => {
    expect(metrics).toEqual({ halfHeight: 368, fullHeight: 688 });

    // Half-to-full grows height 1:1 with zero translateY
    expect(computeMobileSheetVisual(520, metrics)).toEqual({ heightPx: 520, translateYPx: 0 });
    expect(computeMobileSheetVisual(688, metrics)).toEqual({ heightPx: 688, translateYPx: 0 });

    // Below half holds halfHeight and slides downward cleanly
    expect(computeMobileSheetVisual(200, metrics)).toEqual({ heightPx: 368, translateYPx: 168 });
    expect(computeMobileSheetVisual(0, metrics)).toEqual({ heightPx: 368, translateYPx: 368 });

    // Above full applies gentle rubber-band resistance capped at +36px
    const over = computeMobileSheetVisual(900, metrics);
    expect(over.translateYPx).toBe(0);
    expect(over.heightPx).toBeGreaterThan(688);
    expect(over.heightPx).toBeLessThanOrEqual(724);
  });

  it("snaps smoothly to the nearest detent on slow release and honors flick velocity", () => {
    // Slow release strictly chooses nearest detent
    expect(
      resolveMobileSheetDetent({ visibleHeight: 580, velocityY: 0, startDetent: "half", metrics })
    ).toBe("full");
    expect(
      resolveMobileSheetDetent({ visibleHeight: 450, velocityY: 0, startDetent: "full", metrics })
    ).toBe("half");
    expect(
      resolveMobileSheetDetent({ visibleHeight: 150, velocityY: 0, startDetent: "half", metrics })
    ).toBe("closed");

    // Upward flick from half opens full
    expect(
      resolveMobileSheetDetent({ visibleHeight: 420, velocityY: -0.9, startDetent: "half", metrics })
    ).toBe("full");

    // Moderate downward flick from full steps cleanly to half rather than dismissing abruptly
    expect(
      resolveMobileSheetDetent({ visibleHeight: 560, velocityY: 0.9, startDetent: "full", metrics })
    ).toBe("half");

    // Downward flick from half closes cleanly
    expect(
      resolveMobileSheetDetent({ visibleHeight: 310, velocityY: 0.95, startDetent: "half", metrics })
    ).toBe("closed");
  });
});

describe("Horizontal overflow fade helpers", () => {
  it("reports overflowing side(s) and builds directional CSS linear-gradient masks", () => {
    expect(
      computeHorizontalOverflowState({ scrollLeft: 0, clientWidth: 300, scrollWidth: 300 }).side
    ).toBe("none");
    expect(buildHorizontalOverflowMask("none")).toBe("");

    expect(
      computeHorizontalOverflowState({ scrollLeft: 0, clientWidth: 300, scrollWidth: 620 }).side
    ).toBe("right");
    expect(buildHorizontalOverflowMask("right", 28)).toBe(
      "linear-gradient(to right, #000 0%, #000 calc(100% - 28px), transparent 100%)"
    );

    expect(
      computeHorizontalOverflowState({ scrollLeft: 120, clientWidth: 300, scrollWidth: 620 }).side
    ).toBe("both");
    expect(buildHorizontalOverflowMask("both", 24)).toBe(
      "linear-gradient(to right, transparent 0%, #000 24px, #000 calc(100% - 24px), transparent 100%)"
    );

    expect(
      computeHorizontalOverflowState({ scrollLeft: 320, clientWidth: 300, scrollWidth: 620 }).side
    ).toBe("left");
    expect(buildHorizontalOverflowMask("left", 24)).toBe(
      "linear-gradient(to right, transparent 0%, #000 24px, #000 100%)"
    );
  });

  it("only captures horizontal wheel and Shift+wheel gestures inside vertical scrollers, and allows vertical fallback on standalone bars", () => {
    expect(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 120 })).toBe(0);
    expect(resolveHorizontalWheelDelta({ deltaX: 12, deltaY: 80 })).toBe(0);
    expect(resolveHorizontalWheelDelta({ deltaX: 20, deltaY: 20 })).toBe(0);
    expect(resolveHorizontalWheelDelta({ deltaX: 80, deltaY: 12 })).toBe(80);
    expect(resolveHorizontalWheelDelta({ deltaX: -60, deltaY: 0 })).toBe(-60);
    expect(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 120, shiftKey: true })).toBe(120);
    expect(resolveHorizontalWheelDelta({ deltaX: 90, deltaY: 0, shiftKey: true })).toBe(90);
    expect(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 120 }, { allowVerticalFallback: true })).toBe(120);
    expect(resolveHorizontalWheelDelta({ deltaX: 10, deltaY: -80 }, { allowVerticalFallback: true })).toBe(-80);
    expect(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 120 }, { allowVerticalFallback: false })).toBe(0);
  });

  it("never triggers infinite-scroll proximity on hidden 0x0 sentinels or scroll roots", () => {
    // Hidden display:none sentinel + scroll root (all rects 0x0) must NOT trigger runaway loading
    expect(
      shouldTriggerInfiniteScrollProximity({
        axis: "horizontal",
        sentinelRect: { left: 0, top: 0, width: 0, height: 0 },
        rootRect: { right: 0, bottom: 0, width: 0, height: 0 },
        viewportWidth: 1440,
        viewportHeight: 900,
        prefetchPx: 160,
      })
    ).toBe(false);

    expect(
      shouldTriggerInfiniteScrollProximity({
        axis: "vertical",
        sentinelRect: { left: 0, top: 0, width: 0, height: 0 },
        rootRect: { right: 0, bottom: 0, width: 0, height: 0 },
        viewportWidth: 1440,
        viewportHeight: 900,
        prefetchPx: 240,
      })
    ).toBe(false);

    // Visible sentinel near right/bottom edge triggers normally; far off-edge does not
    expect(
      shouldTriggerInfiniteScrollProximity({
        axis: "horizontal",
        sentinelRect: { left: 380, top: 20, width: 24, height: 32 },
        rootRect: { right: 320, bottom: 60, width: 320, height: 48 },
        viewportWidth: 1440,
        viewportHeight: 900,
        prefetchPx: 160,
      })
    ).toBe(true);

    expect(
      shouldTriggerInfiniteScrollProximity({
        axis: "horizontal",
        sentinelRect: { left: 720, top: 20, width: 24, height: 32 },
        rootRect: { right: 320, bottom: 60, width: 320, height: 48 },
        viewportWidth: 1440,
        viewportHeight: 900,
        prefetchPx: 160,
      })
    ).toBe(false);
  });
});

describe("3D Fly Mode FPS look, pinch-strafe, and touch stick helpers", () => {
  it("maps FPS mouse deltas cleanly and clamps pitch + lock-entry spikes", () => {
    // Mouse right (+dx) turns right (yaw decreases); mouse up (-dy) looks up (pitch decreases)
    const rightUp = compute3DFlyLookStep({ yaw: 0, pitch: 0, dx: 50, dy: -40, sensitivity: 0.0025 });
    expect(rightUp.yaw).toBeLessThan(0);
    expect(rightUp.pitch).toBeLessThan(0);

    // Extreme single-event spikes are clamped
    const spike = compute3DFlyLookStep({ yaw: 0, pitch: 0, dx: 900, dy: 900, sensitivity: 0.0025 });
    expect(Math.abs(spike.yaw)).toBeCloseTo(160 * 0.0025, 5);
    expect(spike.pitch).toBeCloseTo(160 * 0.0025, 5);

    // Pitch stays safely inside [-1.45, 1.45]
    const clampedPitch = compute3DFlyLookStep({ yaw: 0, pitch: 1.4, dx: 0, dy: 160, sensitivity: 0.01 });
    expect(clampedPitch.pitch).toBe(1.45);
  });

  it("flies along ray and strafes in 3D fly pinch step and computes touch stick deadzone", () => {
    const basis = { fx: 0, fy: 0, fz: -1, rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
    const stepped = compute3DPinchStrafeStep({
      camX: 0,
      camY: 0,
      camZ: 400,
      basis,
      factor: 0.85,
      dx: 10,
      dy: 0,
      ndcX: 0,
      ndcY: 0,
      aspect: 1.5,
      max3DRadius: 2000,
    });
    expect(stepped.camZ).toBeLessThan(400);
    expect(stepped.camX).toBeLessThan(0);

    expect(computeStickAxes(1, 1, 30, 0.12)).toMatchObject({ forward: 0, right: 0 });
    expect(computeStickAxes(0, -30, 30, 0.12).forward).toBeCloseTo(1, 3);
  });
});
