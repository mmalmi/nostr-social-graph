import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import {
  isWasmVerifierReady,
  verifyEvent,
  verifyEventsBatch,
  warmupVerifier,
} from "nostr-pubsub/verify";
import {
  clearFetchedLiveUsers,
  closeLiveUserFetcher,
  fetchUserLiveFromRelays,
  requestMissingProfiles,
} from "../examples/src/utils/liveNostr";
import { LiveNostrActivityStream } from "../examples/src/utils/liveActivityStream";
import { CompactSocialGraph } from "../examples/src/worker/compactGraph";
import { requireValidSignature } from "../src/nostrIdentityJson";
import type { NostrListEvent, ProfileEntry } from "../examples/src/worker/protocol";

async function startMockRelay(events: readonly unknown[]) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock relay did not bind to a TCP port");
  }
  const receivedFilters: Record<string, unknown>[] = [];

  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      let frame: unknown;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;
      if (frame[0] === "REQ" && typeof frame[1] === "string") {
        const subId = frame[1];
        for (let i = 2; i < frame.length; i++) {
          if (frame[i] && typeof frame[i] === "object") {
            receivedFilters.push(frame[i] as Record<string, unknown>);
          }
        }
        for (const event of events) {
          socket.send(JSON.stringify(["EVENT", subId, event]));
        }
        socket.send(JSON.stringify(["EOSE", subId]));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${address.port}`,
    receivedFilters,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

describe("nostr-pubsub WASM verifier integration", () => {
  afterEach(async () => {
    clearFetchedLiveUsers();
    await closeLiveUserFetcher();
  });

  it("activates the freestanding libsecp256k1 WASM verifier and rejects tampered events", async () => {
    const ready = await warmupVerifier();
    expect(ready).toBe(true);
    expect(isWasmVerifierReady()).toBe(true);

    const sk = generateSecretKey();
    const valid = finalizeEvent(
      { kind: 1, created_at: 1_700_000_000, tags: [], content: "hello wasm verifier" },
      sk
    );
    const tamperedContent = { ...valid, content: "tampered" };
    const tamperedSig = {
      ...valid,
      sig: `${valid.sig[0] === "0" ? "1" : "0"}${valid.sig.slice(1)}`,
    };

    expect(verifyEvent(valid)).toBe(true);
    expect(verifyEvent(tamperedContent)).toBe(false);
    expect(verifyEvent(tamperedSig)).toBe(false);

    const batch = await verifyEventsBatch([valid, tamperedContent, tamperedSig]);
    expect(batch).toEqual([true, false, false]);

    expect(() => requireValidSignature(valid)).not.toThrow();
    expect(() => requireValidSignature(tamperedSig)).toThrow(
      "event signature verification failed"
    );
  });

  it("fetches user kind 0 and kind 3 via nostr-pubsub and rejects forged relay events", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const friend = getPublicKey(generateSecretKey());
    const attacker = getPublicKey(generateSecretKey());

    const validProfile = finalizeEvent(
      {
        kind: 0,
        created_at: 1_700_000_100,
        tags: [],
        content: JSON.stringify({
          display_name: "Alice Verified",
          nip05: "alice@example.com",
          about: "Signed profile",
        }),
      },
      sk
    );
    const forgedNewerProfile = {
      ...validProfile,
      created_at: 1_700_000_999,
      content: JSON.stringify({ display_name: "Mallory Forged" }),
    };

    const validContacts = finalizeEvent(
      {
        kind: 3,
        created_at: 1_700_000_200,
        tags: [["p", friend]],
        content: "",
      },
      sk
    );
    const forgedNewerContacts = {
      ...validContacts,
      created_at: 1_700_000_999,
      tags: [["p", attacker]],
    };

    const relay = await startMockRelay([
      forgedNewerProfile,
      validProfile,
      forgedNewerContacts,
      validContacts,
    ]);

    try {
      const profiles: ProfileEntry[] = [];
      const lists: NostrListEvent[] = [];

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for verified profile and contacts")),
          4000
        );
        const maybeDone = () => {
          if (profiles.length >= 1 && lists.length >= 1) {
            clearTimeout(timeout);
            stop();
            resolve();
          }
        };
        const stop = fetchUserLiveFromRelays(
          pubkey,
          {
            onProfile: (p) => {
              profiles.push(p);
              maybeDone();
            },
            onListEvent: (ev) => {
              lists.push(ev);
              maybeDone();
            },
          },
          {
            relays: [relay.url],
            timeoutMs: 3000,
            websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket,
            force: true,
          }
        );
      });

      expect(isWasmVerifierReady()).toBe(true);
      expect(profiles).toHaveLength(1);
      expect(profiles[0]).toMatchObject({
        pubKey: pubkey,
        name: "Alice Verified",
        nip05: "alice@example.com",
        about: "Signed profile",
      });
      expect(lists).toHaveLength(1);
      expect(lists[0]).toEqual({
        kind: 3,
        pubkey,
        created_at: 1_700_000_200,
        tags: [["p", friend]],
      });
    } finally {
      await relay.close();
    }
  });

  it("batches and verifies missing kind 0 profiles with requestMissingProfiles", async () => {
    const skA = generateSecretKey();
    const pkA = getPublicKey(skA);
    const skB = generateSecretKey();
    const pkB = getPublicKey(skB);

    const profileA = finalizeEvent(
      {
        kind: 0,
        created_at: 1_700_000_300,
        tags: [],
        content: JSON.stringify({ display_name: "Batched Alice", picture: "https://example.com/a.png" }),
      },
      skA
    );
    const profileB = finalizeEvent(
      {
        kind: 0,
        created_at: 1_700_000_301,
        tags: [],
        content: JSON.stringify({ name: "Batched Bob", nip05: "bob@example.com" }),
      },
      skB
    );
    const forgedB = {
      ...finalizeEvent(
        {
          kind: 0,
          created_at: 1_700_000_999,
          tags: [],
          content: JSON.stringify({ name: "Forged Bob" }),
        },
        skB
      ),
      sig: "0".repeat(128),
    };

    const relay = await startMockRelay([forgedB, profileA, profileB]);
    try {
      const received = new Map<string, { name: string; nip05?: string; picture?: string }>();
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for batched profiles")), 4000);
        const stop = requestMissingProfiles(
          [pkA, pkB],
          (p) => {
            received.set(p.pubKey, { name: p.name, nip05: p.nip05, picture: p.picture });
            if (received.size === 2) {
              clearTimeout(timeout);
              stop();
              resolve();
            }
          },
          {
            relays: [relay.url],
            timeoutMs: 3000,
            websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket,
            force: true,
          }
        );
      });

      expect(received.get(pkA)).toEqual({
        name: "Batched Alice",
        nip05: undefined,
        picture: "https://example.com/a.png",
      });
      expect(received.get(pkB)).toEqual({
        name: "Batched Bob",
        nip05: "bob@example.com",
        picture: undefined,
      });
    } finally {
      await relay.close();
    }
  });

  it("subscribes to live kind 3 and kind 10000 events and forwards verified in-graph list updates", async () => {
    const rootSk = generateSecretKey();
    const rootPk = getPublicKey(rootSk);
    const friendSk = generateSecretKey();
    const friendPk = getPublicKey(friendSk);
    const newFollowPk = getPublicKey(generateSecretKey());
    const mutedPk = getPublicKey(generateSecretKey());
    const strangerSk = generateSecretKey();
    const nowSec = Math.floor(Date.now() / 1000);

    const validFollowList = finalizeEvent(
      {
        kind: 3,
        created_at: nowSec,
        tags: [["p", newFollowPk]],
        content: "",
      },
      friendSk
    );
    const validMuteList = finalizeEvent(
      {
        kind: 10000,
        created_at: nowSec,
        tags: [["p", mutedPk]],
        content: "",
      },
      rootSk
    );
    const forgedFollowList = {
      ...finalizeEvent(
        {
          kind: 3,
          created_at: nowSec + 5,
          tags: [["p", mutedPk]],
          content: "",
        },
        friendSk
      ),
      sig: "0".repeat(128),
    };
    const strangerFollowList = finalizeEvent(
      {
        kind: 3,
        created_at: nowSec,
        tags: [["p", rootPk]],
        content: "",
      },
      strangerSk
    );

    const relay = await startMockRelay([
      forgedFollowList,
      strangerFollowList,
      validFollowList,
      validMuteList,
    ]);
    const receivedLists: NostrListEvent[] = [];
    let mentionCount = 0;
    const stream = new LiveNostrActivityStream(
      {
        onTwinkle: () => {},
        onMention: () => {
          mentionCount++;
        },
        onListEvent: (ev) => {
          receivedLists.push(ev);
        },
      },
      {
        relays: [relay.url],
        enableP2P: false,
        websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket,
      }
    );

    try {
      stream.setGraphIndex([rootPk, friendPk, newFollowPk, mutedPk]);
      stream.setMode("live");

      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error(`Timed out waiting for live list events (got ${receivedLists.length})`)),
          4000
        );
        const poll = setInterval(() => {
          if (receivedLists.length >= 2) {
            clearInterval(poll);
            clearTimeout(deadline);
            resolve();
          }
        }, 25);
      });

      const subscribedKinds = relay.receivedFilters.flatMap((f) =>
        Array.isArray(f.kinds) ? f.kinds : []
      );
      expect(subscribedKinds).toContain(3);
      expect(subscribedKinds).toContain(10000);
      expect(mentionCount).toBe(0);
      expect(receivedLists).toHaveLength(2);

      const graph = CompactSocialGraph.empty(rootPk);
      graph.applyEvent({ kind: 3, pubkey: rootPk, created_at: nowSec - 10, tags: [["p", friendPk]] });
      expect(graph.applyEvents(receivedLists)).toBe(true);
      expect(graph.isFollowing(friendPk, newFollowPk)).toBe(true);
      expect(graph.getFollowDistance(newFollowPk)).toBe(2);
      expect(graph.isMuting(rootPk, mutedPk)).toBe(true);
      expect(graph.isOvermuted(mutedPk)).toBe(true);
    } finally {
      stream.destroy();
      await relay.close();
    }
  });
});
