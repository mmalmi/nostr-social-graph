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
} from "../examples/src/utils/liveNostr";
import { requireValidSignature } from "../src/nostrIdentityJson";
import type { NostrListEvent, ProfileEntry } from "../examples/src/worker/protocol";

async function startMockRelay(events: readonly unknown[]) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock relay did not bind to a TCP port");
  }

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
        for (const event of events) {
          socket.send(JSON.stringify(["EVENT", subId, event]));
        }
        socket.send(JSON.stringify(["EOSE", subId]));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${address.port}`,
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
});
