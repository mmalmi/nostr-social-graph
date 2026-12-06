import { describe, expect, it } from "vitest";
import * as nip19 from "nostr-tools/nip19";
import {
  clearKnownEvents,
  decodeCardRoute,
  encodeProfileRoutePath,
  encodeThreadRoutePath,
  getKnownEvent,
  primeKnownEvent,
  syncCardRouteStack,
  type CardRoute,
} from "../examples/src/utils/cardRouteStack";

const pk = (n: number) => n.toString(16).padStart(64, "0");
const eid = (n: number) => `e${n.toString(16).padStart(63, "0")}`;

describe("cardRouteStack", () => {
  it("decodes npub, nprofile, hex pubkey, note1, and nevent1 routes", () => {
    const pubKey = pk(1);
    const eventId = eid(1);

    expect(decodeCardRoute(pubKey)).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });
    expect(decodeCardRoute(nip19.npubEncode(pubKey))).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });
    expect(decodeCardRoute(`@${nip19.npubEncode(pubKey)}`)).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });
    expect(
      decodeCardRoute(nip19.nprofileEncode({ pubkey: pubKey, relays: ["wss://relay.iris.to"] }))
    ).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });
    expect(
      decodeCardRoute(`@${nip19.nprofileEncode({ pubkey: pubKey, relays: ["wss://relay.iris.to"] })}`)
    ).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });

    expect(decodeCardRoute(nip19.noteEncode(eventId))).toEqual({
      kind: "thread",
      key: `thread:${eventId}`,
      eventId,
    });

    const nevent = nip19.neventEncode({
      id: eventId,
      author: pubKey,
      kind: 1,
      relays: ["wss://relay.iris.to", "https://ignored.example.com"],
    });
    expect(decodeCardRoute(nevent)).toEqual({
      kind: "thread",
      key: `thread:${eventId}`,
      eventId,
      authorHint: pubKey,
      relaysHint: ["wss://relay.iris.to"],
    });

    expect(decodeCardRoute("not-a-valid-nostr-id")).toBeNull();
    expect(decodeCardRoute("")).toBeNull();
  });

  it("round-trips encoded profile and thread route paths", () => {
    const pubKey = pk(2);
    const eventId = eid(2);
    const profilePath = encodeProfileRoutePath(pubKey);
    expect(decodeCardRoute(profilePath.slice(1))).toEqual({
      kind: "profile",
      key: `profile:${pubKey}`,
      pubKey,
    });

    const threadPath = encodeThreadRoutePath({ id: eventId, pubkey: pubKey, kind: 1 });
    expect(threadPath).toBe(`/${nip19.noteEncode(eventId)}`);
    expect(decodeCardRoute(threadPath.slice(1))).toEqual({
      kind: "thread",
      key: `thread:${eventId}`,
      eventId,
    });
  });

  it("maintains bounded LRU resident card stack and preserves thread hints on revisit", () => {
    const p1: CardRoute = { kind: "profile", key: `profile:${pk(1)}`, pubKey: pk(1) };
    const t1: CardRoute = {
      kind: "thread",
      key: `thread:${eid(1)}`,
      eventId: eid(1),
      authorHint: pk(1),
    };
    const p2: CardRoute = { kind: "profile", key: `profile:${pk(2)}`, pubKey: pk(2) };
    const t2: CardRoute = { kind: "thread", key: `thread:${eid(2)}`, eventId: eid(2) };

    let stack = syncCardRouteStack([], p1, 3);
    stack = syncCardRouteStack(stack, t1, 3);
    stack = syncCardRouteStack(stack, p2, 3);
    expect(stack.map((s) => s.key)).toEqual([p1.key, t1.key, p2.key]);

    // Revisiting t1 without authorHint promotes it to MRU while preserving authorHint
    stack = syncCardRouteStack(stack, { kind: "thread", key: t1.key, eventId: eid(1) }, 3);
    expect(stack.map((s) => s.key)).toEqual([p1.key, p2.key, t1.key]);
    expect(stack[2]).toEqual(t1);

    // Adding a 4th distinct entry with maxSize 3 evicts the LRU entry (p1)
    stack = syncCardRouteStack(stack, t2, 3);
    expect(stack.map((s) => s.key)).toEqual([p2.key, t1.key, t2.key]);
  });

  it("caches and retrieves primed events cleanly by lowercase hex id", () => {
    clearKnownEvents();
    const id = eid(9);
    const author = pk(9);
    primeKnownEvent({
      id: id.toUpperCase(),
      pubkey: author.toUpperCase(),
      kind: 1,
      created_at: 1_700_000_000,
      tags: [["p", pk(1)]],
      content: "hello thread",
      sig: "0".repeat(128),
    });

    const cached = getKnownEvent(id);
    expect(cached?.id).toBe(id);
    expect(cached?.pubkey).toBe(author);
    expect(cached?.content).toBe("hello thread");
    expect(getKnownEvent(eid(99))).toBeNull();
  });
});
