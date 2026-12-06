import { stripNostrReferencePrefix } from "@iris/nostr-content/references";
import * as nip19 from "nostr-tools/nip19";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type EventTemplate,
  type VerifiedEvent,
} from "nostr-tools/pure";
import type { BunkerPointer, BunkerSigner } from "nostr-tools/nip46";
import {
  initSharedLoginFlag,
  sharedLogin,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  type SharedLoginAccount,
} from "./sharedLogin";

export const ACCOUNTS_STORAGE_KEY = "iris.graph.accounts.v1";
export const ACTIVE_ACCOUNT_STORAGE_KEY = "iris.graph.activeAccount.v1";

const HEX_64 = /^[0-9a-f]{64}$/i;

export type AccountAuthMethod = "nip07" | "nip46" | "nsec" | "generated" | "npub" | "shared";

export interface StoredBunkerSession {
  clientSecretHex: string;
  pointer: BunkerPointer;
}

export interface GraphAccount {
  pubkey: string;
  npub: string;
  method: AccountAuthMethod;
  nsec?: string;
  bunker?: StoredBunkerSession;
  name?: string;
  createdAt: number;
}

export interface AuthSnapshot {
  accounts: GraphAccount[];
  activePubkey: string | null;
  activeAccount: GraphAccount | null;
  extensionAvailable: boolean;
  extensionPending: boolean;
}

export interface Nip07Extension {
  getPublicKey: () => Promise<string>;
  signEvent: (event: EventTemplate) => Promise<VerifiedEvent>;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function getNostrExtension(): Nip07Extension | null {
  if (typeof window === "undefined") return null;
  const nostr = (window as Window & { nostr?: Nip07Extension }).nostr;
  return nostr && typeof nostr.getPublicKey === "function" && typeof nostr.signEvent === "function"
    ? nostr
    : null;
}

export function accountMethodLabel(method: AccountAuthMethod): string {
  switch (method) {
    case "nip07":
      return "Extension";
    case "nip46":
      return "Remote signer";
    case "nsec":
      return "Secret key";
    case "generated":
      return "Local key";
    case "npub":
      return "Read-only";
    case "shared":
      return "Iris Login";
  }
}

export function canWriteAccount(
  account: GraphAccount | null | undefined,
  extensionPending = false
): boolean {
  if (!account) return false;
  if (account.method === "npub") return false;
  if (account.method === "shared") {
    return sharedLogin.isEnabled();
  }
  if (account.method === "nip07") {
    return getNostrExtension() !== null || extensionPending;
  }
  if (account.method === "nip46") {
    return Boolean(
      account.bunker &&
        HEX_64.test(account.bunker.clientSecretHex) &&
        HEX_64.test(account.bunker.pointer?.pubkey ?? "") &&
        Array.isArray(account.bunker.pointer?.relays) &&
        account.bunker.pointer.relays.length > 0
    );
  }
  return Boolean(extractLocalSecretKey(account));
}

export function extractLocalSecretKey(account: GraphAccount): Uint8Array | null {
  if (!account.nsec) return null;
  try {
    const decoded = nip19.decode(account.nsec);
    if (decoded.type !== "nsec") return null;
    const sk = decoded.data as Uint8Array;
    if (getPublicKey(sk).toLowerCase() !== account.pubkey.toLowerCase()) return null;
    return sk;
  } catch {
    return null;
  }
}

export type ParsedKeyInput =
  | { kind: "bunker"; input: string }
  | { kind: "account"; account: GraphAccount }
  | { kind: "invalid" };

export function parseAccountInput(raw: string): ParsedKeyInput {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "invalid" };

  if (/^bunker:\/\//i.test(trimmed)) {
    return { kind: "bunker", input: trimmed };
  }

  const stripped = stripNostrReferencePrefix(trimmed);
  if (HEX_64.test(stripped)) {
    const pk = stripped.toLowerCase();
    return {
      kind: "account",
      account: {
        pubkey: pk,
        npub: nip19.npubEncode(pk),
        method: "npub",
        createdAt: Date.now(),
      },
    };
  }

  try {
    const decoded = nip19.decode(stripped);
    if (decoded.type === "npub" && typeof decoded.data === "string") {
      const pk = decoded.data.toLowerCase();
      return {
        kind: "account",
        account: {
          pubkey: pk,
          npub: nip19.npubEncode(pk),
          method: "npub",
          createdAt: Date.now(),
        },
      };
    }
    if (decoded.type === "nprofile" && decoded.data?.pubkey) {
      const pk = decoded.data.pubkey.toLowerCase();
      return {
        kind: "account",
        account: {
          pubkey: pk,
          npub: nip19.npubEncode(pk),
          method: "npub",
          createdAt: Date.now(),
        },
      };
    }
    if (decoded.type === "nsec") {
      const sk = decoded.data as Uint8Array;
      const pk = getPublicKey(sk).toLowerCase();
      return {
        kind: "account",
        account: {
          pubkey: pk,
          npub: nip19.npubEncode(pk),
          method: "nsec",
          nsec: nip19.nsecEncode(sk),
          createdAt: Date.now(),
        },
      };
    }
  } catch {
    return { kind: "invalid" };
  }

  return { kind: "invalid" };
}

function validateStoredAccount(raw: unknown): GraphAccount | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cand = raw as Partial<GraphAccount>;
  if (typeof cand.pubkey !== "string" || !HEX_64.test(cand.pubkey)) return null;
  const pk = cand.pubkey.toLowerCase();
  const validMethod: AccountAuthMethod =
    cand.method === "nip07" ||
    cand.method === "nip46" ||
    cand.method === "nsec" ||
    cand.method === "generated" ||
    cand.method === "npub"
      ? cand.method
      : "npub";

  let method: AccountAuthMethod = validMethod;
  let nsec = typeof cand.nsec === "string" ? cand.nsec : undefined;
  let bunker: StoredBunkerSession | undefined;

  if (method === "nip46") {
    nsec = undefined;
    if (
      cand.bunker &&
      typeof cand.bunker.clientSecretHex === "string" &&
      HEX_64.test(cand.bunker.clientSecretHex) &&
      cand.bunker.pointer &&
      typeof cand.bunker.pointer.pubkey === "string" &&
      HEX_64.test(cand.bunker.pointer.pubkey) &&
      Array.isArray(cand.bunker.pointer.relays) &&
      cand.bunker.pointer.relays.length > 0
    ) {
      bunker = {
        clientSecretHex: cand.bunker.clientSecretHex.toLowerCase(),
        pointer: {
          pubkey: cand.bunker.pointer.pubkey.toLowerCase(),
          relays: cand.bunker.pointer.relays.filter((r): r is string => typeof r === "string"),
          secret: typeof cand.bunker.pointer.secret === "string" ? cand.bunker.pointer.secret : null,
        },
      };
    } else {
      method = "npub";
    }
  } else if (method === "nip07" || method === "npub") {
    nsec = undefined;
  } else if (nsec) {
    try {
      const decoded = nip19.decode(nsec);
      if (decoded.type !== "nsec" || getPublicKey(decoded.data as Uint8Array).toLowerCase() !== pk) {
        nsec = undefined;
        method = "npub";
      }
    } catch {
      nsec = undefined;
      method = "npub";
    }
  } else {
    method = "npub";
  }

  return {
    pubkey: pk,
    npub: nip19.npubEncode(pk),
    method,
    nsec,
    bunker,
    name: typeof cand.name === "string" && cand.name.trim() ? cand.name.trim() : undefined,
    createdAt: typeof cand.createdAt === "number" ? cand.createdAt : Date.now(),
  };
}

function loadStoredAccounts(): GraphAccount[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(ACCOUNTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const byPk = new Map<string, GraphAccount>();
    for (const item of parsed) {
      const acc = validateStoredAccount(item);
      if (acc) byPk.set(acc.pubkey, acc);
    }
    return [...byPk.values()].sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

function loadStoredActivePubkey(accounts: GraphAccount[]): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(ACTIVE_ACCOUNT_STORAGE_KEY)?.trim().toLowerCase();
    if (!raw || !HEX_64.test(raw)) return null;
    return accounts.some((a) => a.pubkey === raw) ? raw : null;
  } catch {
    return null;
  }
}

function saveAccounts(accounts: GraphAccount[], activePubkey: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const localAccounts = accounts.filter((a) => a.method !== "shared");
    const activeIsShared = activePubkey
      ? accounts.some((a) => a.pubkey === activePubkey && a.method === "shared")
      : false;
    localStorage.setItem(ACCOUNTS_STORAGE_KEY, JSON.stringify(localAccounts));
    if (activePubkey && !activeIsShared) {
      localStorage.setItem(ACTIVE_ACCOUNT_STORAGE_KEY, activePubkey);
    } else {
      localStorage.removeItem(ACTIVE_ACCOUNT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Pure, fail-safe contact list (kind 3) draft builder for one or more Follow / Unfollow
 * deltas. Preserves all non-"p" tags, existing "p" tag relay hints & petnames, existing
 * content, and monotonic created_at so we never strip metadata from a user's list.
 */
export function applyFollowDeltasToContactsDraft(
  baseEvent: { tags: readonly string[][]; content?: string; created_at?: number } | null,
  deltas: ReadonlyMap<string, boolean> | ReadonlyArray<readonly [string, boolean]>,
  nowSec = Math.floor(Date.now() / 1000)
): EventTemplate {
  const opMap = new Map<string, boolean>();
  for (const [rawPk, shouldFollow] of deltas) {
    const pk = rawPk.trim().toLowerCase();
    if (!HEX_64.test(pk)) {
      throw new Error("Invalid target pubkey.");
    }
    opMap.set(pk, shouldFollow);
  }

  const nextTags: string[][] = [];
  const seenP = new Set<string>();
  const existingTags = Array.isArray(baseEvent?.tags) ? baseEvent.tags : [];

  for (const tag of existingTags) {
    if (!Array.isArray(tag) || tag.length === 0) continue;
    if (tag[0] === "p" && typeof tag[1] === "string") {
      const pk = tag[1].trim().toLowerCase();
      if (!HEX_64.test(pk)) {
        nextTags.push([...tag]);
        continue;
      }
      if (opMap.get(pk) === false) {
        continue;
      }
      if (seenP.has(pk)) continue;
      seenP.add(pk);
      nextTags.push([tag[0], pk, ...tag.slice(2)]);
    } else {
      nextTags.push([...tag]);
    }
  }

  for (const [pk, shouldFollow] of opMap) {
    if (shouldFollow && !seenP.has(pk)) {
      seenP.add(pk);
      nextTags.push(["p", pk]);
    }
  }

  const createdAt = Math.max(nowSec, (baseEvent?.created_at ?? -1) + 1);
  return {
    kind: 3,
    created_at: createdAt,
    tags: nextTags,
    content: typeof baseEvent?.content === "string" ? baseEvent.content : "",
  };
}

export function buildUpdatedContactsDraft(
  baseEvent: { tags: readonly string[][]; content?: string; created_at?: number } | null,
  targetPubkey: string,
  shouldFollow: boolean,
  nowSec = Math.floor(Date.now() / 1000)
): EventTemplate {
  return applyFollowDeltasToContactsDraft(baseEvent, [[targetPubkey, shouldFollow]], nowSec);
}

/**
 * Decide which "View as" root to display for a signed-in user:
 * - If the signed-in user has follows (> 0) and the viewer didn't explicitly pick someone else,
 *   switch to the signed-in user's own graph perspective.
 * - If the signed-in user has 0 follows, keep the default "View as" root (or the current
 *   non-empty view-as perspective) so the graph stays populated and usable.
 */
export function resolvePostSignInViewAs(params: {
  signedInPubkey: string;
  signedInFollowCount: number;
  currentViewAs: string;
  defaultRoot: string;
  manualViewAs: boolean;
}): string {
  const signedPk = params.signedInPubkey.toLowerCase();
  const current = params.currentViewAs.toLowerCase();
  const def = params.defaultRoot.toLowerCase();

  if (params.signedInFollowCount > 0) {
    if (params.manualViewAs && current !== def && current !== signedPk) {
      return current;
    }
    return signedPk;
  }

  // Signed-in user has 0 follows -> never leave viewAs pointing at an empty graph
  return current === signedPk ? def : current;
}

const activeBunkers = new Map<string, BunkerSigner>();

async function closeBunkerForPubkey(pubkey: string): Promise<void> {
  const existing = activeBunkers.get(pubkey);
  if (existing) {
    activeBunkers.delete(pubkey);
    await existing.close().catch(() => {});
  }
}

export async function signAccountEvent(
  account: GraphAccount,
  draft: EventTemplate
): Promise<VerifiedEvent> {
  if (account.method === "npub") {
    throw new Error("This account is read-only. Sign in with an extension, remote signer, or secret key to follow users.");
  }

  if (account.method === "nsec" || account.method === "generated") {
    const sk = extractLocalSecretKey(account);
    if (!sk) throw new Error("Signing key is unavailable for this profile.");
    return finalizeEvent(draft, sk);
  }

  if (account.method === "nip07") {
    const ext = getNostrExtension();
    if (!ext) {
      throw new Error("Open your Nostr browser extension to sign this action.");
    }
    const extPk = (await ext.getPublicKey()).trim().toLowerCase();
    if (extPk !== account.pubkey.toLowerCase()) {
      throw new Error("Your Nostr extension is using a different account. Switch it back or sign in again.");
    }
    const signed = await ext.signEvent(draft);
    if (!signed || signed.pubkey?.toLowerCase() !== account.pubkey.toLowerCase()) {
      throw new Error("Extension returned an unexpected signed event.");
    }
    return signed;
  }

  if (account.method === "nip46") {
    if (!account.bunker) {
      throw new Error("Reconnect your remote signer to sign actions.");
    }
    const { BunkerSigner: BunkerCtor } = await import("nostr-tools/nip46");
    let signer = activeBunkers.get(account.pubkey);
    if (!signer) {
      signer = BunkerCtor.fromBunker(
        hexToBytes(account.bunker.clientSecretHex),
        account.bunker.pointer
      );
      activeBunkers.set(account.pubkey, signer);
    }
    return await signer.signEvent(draft);
  }

  if (account.method === "shared") {
    if (!sharedLogin.isEnabled()) {
      throw new Error("Shared login is disabled.");
    }
    const signer = sharedLogin.createEventSigner(account.pubkey);
    const signed = await signer.signEvent(draft);
    if (!signed || signed.pubkey?.toLowerCase() !== account.pubkey.toLowerCase() || !verifyEvent(signed)) {
      throw new Error("Iris Login returned an unexpected signed event.");
    }
    return signed;
  }

  throw new Error("Unsupported account signing method.");
}

type AuthListener = (snapshot: AuthSnapshot) => void;

const EXTENSION_PROBE_DELAYS_MS = [50, 150, 350, 750, 1500];

function formatSecretFreeBunkerUrl(pubkey: string, relays: readonly string[]): string {
  const url = new URL(`bunker://${pubkey.toLowerCase()}`);
  for (const relay of relays) {
    url.searchParams.append("relay", relay);
  }
  return url.toString();
}

class GraphAuthStore {
  private accounts: GraphAccount[];
  private activePubkey: string | null;
  private extensionAvailable = false;
  private extensionPending = false;
  private listeners = new Set<AuthListener>();
  private probeStarted = false;
  private sharedHydrationStarted = false;

  constructor() {
    initSharedLoginFlag();
    this.accounts = loadStoredAccounts();
    this.activePubkey = loadStoredActivePubkey(this.accounts);
    if (sharedLogin.isEnabled() && !this.activePubkey) {
      const selection = sharedLogin.readSelection();
      if (selection?.kind === "shared") {
        if (!this.accounts.some((a) => a.pubkey === selection.pubkey)) {
          this.accounts = [
            ...this.accounts,
            {
              pubkey: selection.pubkey,
              npub: nip19.npubEncode(selection.pubkey),
              method: "shared",
              name: selection.name,
              createdAt: Date.now(),
            },
          ];
        }
        this.activePubkey = selection.pubkey;
      }
    }
    this.extensionAvailable = getNostrExtension() !== null;
    this.extensionPending = !this.extensionAvailable && typeof window !== "undefined";
  }

  private snapshot(): AuthSnapshot {
    const activeAccount = this.activePubkey
      ? this.accounts.find((a) => a.pubkey === this.activePubkey) ?? null
      : null;
    return {
      accounts: this.accounts,
      activePubkey: activeAccount?.pubkey ?? null,
      activeAccount,
      extensionAvailable: this.extensionAvailable,
      extensionPending: this.extensionPending,
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const fn of this.listeners) fn(snap);
  }

  getSnapshot(): AuthSnapshot {
    return this.snapshot();
  }

  subscribe(listener: AuthListener): () => void {
    this.listeners.add(listener);
    this.ensureExtensionProbes();
    this.ensureSharedHydration();
    return () => this.listeners.delete(listener);
  }

  private ensureSharedHydration(): void {
    if (this.sharedHydrationStarted || typeof window === "undefined") return;
    this.sharedHydrationStarted = true;
    initSharedLoginFlag();
    if (!sharedLogin.isEnabled()) return;
    void this.hydrateSharedAccounts();
  }

  private mergeSharedAccounts(sharedAccounts: readonly SharedLoginAccount[]): void {
    const localAccounts = this.accounts.filter((entry) => entry.method !== "shared");
    const localPubkeys = new Set(localAccounts.map((entry) => entry.pubkey));
    const mergedShared: GraphAccount[] = [];
    for (const item of sharedAccounts) {
      if (localPubkeys.has(item.pubkey)) continue;
      const previous = this.accounts.find(
        (entry) => entry.pubkey === item.pubkey && entry.method === "shared"
      );
      mergedShared.push({
        pubkey: item.pubkey,
        npub: item.npub,
        method: "shared",
        name: item.name ?? previous?.name,
        createdAt: previous?.createdAt ?? (item.createdAt || Date.now()),
      });
    }
    this.accounts = [...localAccounts, ...mergedShared].sort((a, b) => a.createdAt - b.createdAt);
  }

  async hydrateSharedAccounts(): Promise<void> {
    if (!sharedLogin.isEnabled()) return;
    const current = this.activePubkey
      ? this.accounts.find((a) => a.pubkey === this.activePubkey) ?? null
      : null;
    const resolution = await sharedLogin.resolveStartupSession({
      currentAccountKind: current ? (current.method === "shared" ? "shared" : "local") : "none",
      currentPubkey: current?.pubkey ?? null,
      timeoutMs: 3_500,
    });
    if (!sharedLogin.isEnabled()) return;
    if (resolution.session) {
      this.mergeSharedAccounts(resolution.accounts);
    }

    if (resolution.action === "activate") {
      if (!this.accounts.some((a) => a.pubkey === resolution.account.pubkey)) {
        this.accounts = [
          ...this.accounts,
          {
            pubkey: resolution.account.pubkey,
            npub: resolution.account.npub,
            method: "shared" as const,
            name: resolution.account.name,
            createdAt: resolution.account.createdAt || Date.now(),
          },
        ].sort((a, b) => a.createdAt - b.createdAt);
      }
      this.activePubkey = resolution.account.pubkey;
      this.emit();
      return;
    }

    if (resolution.action === "sign_out") {
      const active = this.activePubkey
        ? this.accounts.find((a) => a.pubkey === this.activePubkey) ?? null
        : null;
      if (!active || active.method === "shared") {
        this.activePubkey = null;
        saveAccounts(this.accounts, this.activePubkey);
      }
      this.emit();
      return;
    }

    this.emit();
  }

  private persistSharedSelectionForActive(): void {
    if (!sharedLogin.isEnabled()) return;
    if (!this.activePubkey) {
      void sharedLogin.signOut();
      return;
    }
    const active = this.accounts.find((a) => a.pubkey === this.activePubkey);
    if (!active) {
      void sharedLogin.signOut();
      return;
    }
    if (active.method === "shared") {
      void sharedLogin.selectSharedAccount(active.pubkey, active.name ? { name: active.name } : undefined);
    } else {
      sharedLogin.selectLocalAccount(active.pubkey);
    }
  }

  syncExtensionAvailability(): boolean {
    const available = getNostrExtension() !== null;
    const changed = available !== this.extensionAvailable || (available && this.extensionPending);
    this.extensionAvailable = available;
    if (available) this.extensionPending = false;
    if (changed) this.emit();
    return available;
  }

  private ensureExtensionProbes(): void {
    if (this.probeStarted || typeof window === "undefined") return;
    this.probeStarted = true;
    if (this.syncExtensionAvailability()) return;

    const onFocus = () => {
      this.syncExtensionAvailability();
    };
    window.addEventListener("focus", onFocus);

    let idx = 0;
    const runProbe = () => {
      if (this.syncExtensionAvailability()) return;
      if (idx >= EXTENSION_PROBE_DELAYS_MS.length) {
        if (this.extensionPending) {
          this.extensionPending = false;
          this.emit();
        }
        return;
      }
      const delay = EXTENSION_PROBE_DELAYS_MS[idx++];
      setTimeout(runProbe, delay);
    };
    runProbe();
  }

  upsertAndActivate(
    account: GraphAccount,
    options: { writeSelection?: boolean } = {}
  ): GraphAccount {
    sharedLogin.bumpUserEpoch();
    const prev = this.accounts.find((a) => a.pubkey === account.pubkey);
    const merged: GraphAccount = {
      ...account,
      createdAt: prev?.createdAt ?? account.createdAt,
      name: account.name ?? prev?.name,
    };
    this.accounts = [...this.accounts.filter((a) => a.pubkey !== merged.pubkey), merged].sort(
      (a, b) => a.createdAt - b.createdAt
    );
    this.activePubkey = merged.pubkey;
    saveAccounts(this.accounts, this.activePubkey);
    if (options.writeSelection !== false) {
      this.persistSharedSelectionForActive();
    }
    this.emit();
    return merged;
  }

  switchAccount(pubkey: string): void {
    const pk = pubkey.toLowerCase();
    if (!this.accounts.some((a) => a.pubkey === pk)) return;
    sharedLogin.bumpUserEpoch();
    this.activePubkey = pk;
    saveAccounts(this.accounts, this.activePubkey);
    this.persistSharedSelectionForActive();
    this.emit();
  }

  signOut(pubkey?: string): void {
    sharedLogin.bumpUserEpoch();
    const target = (pubkey ?? this.activePubkey)?.toLowerCase() ?? null;
    if (!target) return;
    const targetAccount = this.accounts.find((a) => a.pubkey === target) ?? null;
    const wasActive = this.activePubkey === target;
    void closeBunkerForPubkey(target);
    if (targetAccount?.method === "shared") {
      if (!wasActive) return;
      this.activePubkey = null;
      saveAccounts(this.accounts, this.activePubkey);
      if (sharedLogin.isEnabled()) {
        void sharedLogin.signOut();
      }
      this.emit();
      return;
    }
    this.accounts = this.accounts.filter((a) => a.pubkey !== target);
    if (wasActive) {
      this.activePubkey = this.accounts.find((a) => a.method !== "shared")?.pubkey ?? null;
    }
    saveAccounts(this.accounts, this.activePubkey);
    if (wasActive && !this.activePubkey) {
      if (sharedLogin.isEnabled()) {
        void sharedLogin.signOut();
      }
    } else {
      this.persistSharedSelectionForActive();
    }
    this.emit();
  }

  async signInWithSharedLogin(pubkey?: string): Promise<GraphAccount> {
    const session = await sharedLogin.getSession({ timeoutMs: 3_500 });
    this.mergeSharedAccounts(session.accounts);
    const normalized = pubkey?.trim().toLowerCase();
    const target = normalized
      ? session.accounts.find((item) => item.pubkey === normalized)
      : (session.activeAccount ?? session.accounts.at(-1));
    if (!target) {
      throw new Error("No Iris Login profile was found.");
    }
    const verifiedPubkey = await sharedLogin.getClient().getPublicKey(target.pubkey);
    await sharedLogin.selectSharedAccount(
      verifiedPubkey,
      target.name ? { name: target.name } : undefined
    );
    return this.upsertAndActivate(
      {
        pubkey: verifiedPubkey,
        npub: nip19.npubEncode(verifiedPubkey),
        method: "shared",
        name: target.name,
        createdAt: target.createdAt || Date.now(),
      },
      { writeSelection: false }
    );
  }

  async signInWithExtension(): Promise<GraphAccount> {
    this.syncExtensionAvailability();
    const ext = getNostrExtension();
    if (!ext) {
      throw new Error("No Nostr browser extension detected.");
    }
    const pubkey = (await ext.getPublicKey()).trim().toLowerCase();
    if (!HEX_64.test(pubkey)) {
      throw new Error("Extension returned an invalid public key.");
    }
    if (sharedLogin.isEnabled()) {
      const shared = await sharedLogin.registerExtension({ pubkey });
      if (shared) {
        return this.upsertAndActivate(
          {
            pubkey: shared.pubkey,
            npub: shared.npub,
            method: "shared",
            name: shared.name,
            createdAt: shared.createdAt || Date.now(),
          },
          { writeSelection: false }
        );
      }
    }
    return this.upsertAndActivate({
      pubkey,
      npub: nip19.npubEncode(pubkey),
      method: "nip07",
      createdAt: Date.now(),
    });
  }

  async signInWithBunker(input: string, signal?: AbortSignal): Promise<GraphAccount> {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Enter a bunker:// link or NIP-05 remote signer address.");
    }
    const { BunkerSigner: BunkerCtor, parseBunkerInput } = await import("nostr-tools/nip46");
    const pointer = await parseBunkerInput(trimmed);
    if (signal?.aborted) throw new Error("Cancelled.");
    if (!pointer || !HEX_64.test(pointer.pubkey) || pointer.relays.length === 0) {
      throw new Error("Invalid bunker:// URI or remote signer address.");
    }
    const clientSecret = generateSecretKey();
    const signer = BunkerCtor.fromBunker(clientSecret, pointer);
    const abortHandler = () => {
      void signer.close().catch(() => {});
    };
    signal?.addEventListener("abort", abortHandler, { once: true });
    try {
      await signer.sendRequest("connect", [
        pointer.pubkey,
        pointer.secret || "",
        SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
        JSON.stringify({ name: "Iris Social Graph" }),
      ]);
      if (signal?.aborted) throw new Error("Cancelled.");
      const userPubkey = (await signer.getPublicKey()).trim().toLowerCase();
      if (!HEX_64.test(userPubkey)) {
        throw new Error("Remote signer returned an invalid public key.");
      }
      const clientSecretHex = bytesToHex(clientSecret);
      const connection = formatSecretFreeBunkerUrl(
        signer.bp.pubkey || pointer.pubkey,
        signer.bp.relays.length > 0 ? signer.bp.relays : pointer.relays
      );
      if (sharedLogin.isEnabled()) {
        const shared = await sharedLogin.importRemoteSigner(
          { pubkey: userPubkey, connection, clientKey: clientSecretHex },
          { signal }
        );
        if (signal?.aborted) throw new Error("Cancelled.");
        if (shared) {
          clientSecret.fill(0);
          await signer.close().catch(() => {});
          return this.upsertAndActivate(
            {
              pubkey: shared.pubkey,
              npub: shared.npub,
              method: "shared",
              name: shared.name,
              createdAt: shared.createdAt || Date.now(),
            },
            { writeSelection: false }
          );
        }
      }
      await closeBunkerForPubkey(userPubkey);
      activeBunkers.set(userPubkey, signer);
      return this.upsertAndActivate({
        pubkey: userPubkey,
        npub: nip19.npubEncode(userPubkey),
        method: "nip46",
        bunker: {
          clientSecretHex,
          pointer: {
            pubkey: (signer.bp.pubkey || pointer.pubkey).toLowerCase(),
            relays: [...(signer.bp.relays.length > 0 ? signer.bp.relays : pointer.relays)],
            secret: null,
          },
        },
        createdAt: Date.now(),
      });
    } catch (err) {
      await signer.close().catch(() => {});
      throw err;
    } finally {
      signal?.removeEventListener("abort", abortHandler);
    }
  }

  async signInWithKeyInput(input: string, signal?: AbortSignal): Promise<GraphAccount> {
    const parsed = parseAccountInput(input);
    if (parsed.kind === "bunker") {
      return await this.signInWithBunker(parsed.input, signal);
    }
    if (parsed.kind === "invalid") {
      throw new Error("Enter a valid nsec, npub, hex key, or bunker:// URI.");
    }
    if (parsed.account.method === "nsec" && parsed.account.nsec && sharedLogin.isEnabled()) {
      const shared = await sharedLogin.importNsec(parsed.account.nsec, { signal });
      if (shared) {
        return this.upsertAndActivate(
          {
            pubkey: shared.pubkey,
            npub: shared.npub,
            method: "shared",
            name: shared.name,
            createdAt: shared.createdAt || Date.now(),
          },
          { writeSelection: false }
        );
      }
    }
    return this.upsertAndActivate(parsed.account);
  }

  async createAccount(
    name?: string
  ): Promise<{ account: GraphAccount; profileEvent: VerifiedEvent | null }> {
    const rawName = name?.trim() || "";
    if (rawName && parseAccountInput(rawName).kind !== "invalid") {
      throw new Error("That looks like a Nostr key. Sign in with it instead.");
    }
    const trimmedName = rawName.slice(0, 80);
    if (sharedLogin.isEnabled()) {
      const created = await sharedLogin.createAccount({
        name: trimmedName || undefined,
      });
      if (created) {
        const account = this.upsertAndActivate(
          {
            pubkey: created.pubkey,
            npub: created.npub,
            method: "shared",
            name: trimmedName || created.name,
            createdAt: created.createdAt || Date.now(),
          },
          { writeSelection: false }
        );
        const profileEvent = trimmedName
          ? await signAccountEvent(account, {
              kind: 0,
              created_at: Math.floor(Date.now() / 1000),
              tags: [],
              content: JSON.stringify({ name: trimmedName, display_name: trimmedName }),
            })
          : null;
        return { account, profileEvent };
      }
    }
    return this.createFreshAccount(trimmedName);
  }

  createFreshAccount(name?: string): { account: GraphAccount; profileEvent: VerifiedEvent | null } {
    const rawName = name?.trim() || "";
    if (rawName && parseAccountInput(rawName).kind !== "invalid") {
      throw new Error("That looks like a Nostr key. Sign in with it instead.");
    }
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk).toLowerCase();
    const trimmedName = rawName.slice(0, 80);
    const account = this.upsertAndActivate({
      pubkey,
      npub: nip19.npubEncode(pubkey),
      method: "generated",
      nsec: nip19.nsecEncode(sk),
      name: trimmedName || undefined,
      createdAt: Date.now(),
    });
    const profileEvent = trimmedName
      ? finalizeEvent(
          {
            kind: 0,
            created_at: Math.floor(Date.now() / 1000),
            tags: [],
            content: JSON.stringify({ name: trimmedName, display_name: trimmedName }),
          },
          sk
        )
      : null;
    return { account, profileEvent };
  }
}

export const authStore = new GraphAuthStore();
