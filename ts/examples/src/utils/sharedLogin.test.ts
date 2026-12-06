import { describe, expect, it } from "vitest";
import {
  applySharedLoginFlag,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  type SharedLoginStorage,
} from "@iris/identity/sharedLogin";
import { accountMethodLabel, canWriteAccount } from "./auth";
import { getSharedLoginBackupUrl, getSharedLoginOrigin } from "./sharedLogin";

function makeStorage(): SharedLoginStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("graph examples shared login", () => {
  it("enables shared login by default on graph.iris.to and keeps non-allowlisted origins off", () => {
    const storage = makeStorage();
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.iris.to" })).toBe(true);
    expect(isSharedLoginEnabledCore(storage, { origin: "http://localhost:5173" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "http://127.0.0.1:5173" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.hashtree.cc" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://example.com" })).toBe(false);

    const optOut = applySharedLoginFlag({
      href: "https://graph.iris.to/?irisLogin=0",
      storage,
      stripParam: false,
    });
    expect(optOut.enabled).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.iris.to" })).toBe(false);

    const localStorageMap = makeStorage();
    const optIn = applySharedLoginFlag({
      href: "http://localhost:5173/?irisLogin=1",
      storage: localStorageMap,
      stripParam: false,
    });
    expect(optIn.enabled).toBe(true);
    expect(isSharedLoginEnabledCore(localStorageMap, { origin: "http://localhost:5173" })).toBe(true);
  });

  it("labels shared accounts as Iris Login and builds login.iris.to backup URLs", () => {
    expect(accountMethodLabel("shared")).toBe("Iris Login");
    expect(getSharedLoginOrigin()).toBe("https://login.iris.to");
    expect(getSharedLoginBackupUrl("npub1example", getSharedLoginOrigin())).toBe(
      "https://login.iris.to/#backup=npub1example"
    );
    expect(
      canWriteAccount({
        pubkey: "a".repeat(64),
        npub: "npub1example",
        method: "shared",
        createdAt: 1,
      })
    ).toBe(false);
  });
});
