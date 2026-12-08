import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import {
  isWasmVerifierReady,
  verifyEvent,
  verifyEventsBatch,
  warmupVerifier,
} from "nostr-pubsub/verify";
import { requireValidSignature } from "../src/nostrIdentityJson";

describe("nostr-pubsub WASM verifier integration", () => {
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
});
